// 分段增量渲染、审片、灰模与母版输出。命令和编码档位见 README。
import {afterRender, reserveOutput, finishJob, deferCleanup} from './project_job';
import {collectInputs} from './inputs';
import {fileSha256, tryLock, parseCliArg, parsePositiveInt, probeFreeDiskGB, probeSystemEnvironment,
  resolveFfmpegBinary, type EnvironmentReport} from './env_probe.mjs';
import {concatVideoSlicesLossless, muxSlicesWithMasterAudio, publishVideo, verifyMediaContainer} from './media';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import type {ChromiumOptions, FfmpegOverrideFn} from '@remotion/renderer';
import {
  SECTIONS_MANIFEST,
  type SectionSpec,
} from '../src/config/sections.manifest';
import {STAGE_FPS, STAGE_HEIGHT, STAGE_WIDTH} from '../src/config/stage.constants';
import {audioEnvelopes, timelineGrid} from '../src/data/ledger.hooks';
import {SCENE_REGISTRY} from '../src/scenes/registry';
import {ensureRemotionBundle} from './bundle_cache';
import {runPreflight} from './preflight';
import type {BrowserHandle, BrowserOptions, OpenedBrowserSession} from './runtime';

type RenderMode =
  | 'inspect-clip'
  | 'benchmark'
  | 'animatic'
  | 'scene'
  | 'firstcut'
  | 'master4k-lite'
  | 'master4k-lossless'
  | 'clean';

type SectionEncodeTier = 'firstcut' | 'master4k-lite' | 'master4k-lossless';

interface EncodingProfile {
  tierName: SectionEncodeTier;
  scale: number;
  is4K: boolean;
  imageFormat: 'jpeg' | 'png';
  jpegQuality: number;
  x264Preset: 'medium' | 'slow';
  crf: number;
  encodingMaxRate: string | null;
  encodingBufferSize: string | null;
  signature: string;
}

const ENCODING_PROFILES: Record<SectionEncodeTier, EncodingProfile> = {
  firstcut: {
    tierName: 'firstcut',
    scale: 1,
    is4K: false,
    imageFormat: 'jpeg',
    jpegQuality: 92,
    x264Preset: 'medium',
    crf: 19,
    encodingMaxRate: '22M',
    encodingBufferSize: '44M',
    signature: 'firstcut|1080p60|jpeg92|medium|crf19|vbv22M-44M|stitchable1',
  },
  'master4k-lite': {
    tierName: 'master4k-lite',
    scale: 2,
    is4K: true,
    imageFormat: 'jpeg',
    jpegQuality: 92,
    x264Preset: 'medium',
    crf: 19,
    encodingMaxRate: '55M',
    encodingBufferSize: '110M',
    signature: '4k-lite|2160p60|jpeg92|medium|crf19|vbv55M-110M|stitchable1',
  },
  'master4k-lossless': {
    tierName: 'master4k-lossless',
    scale: 2,
    is4K: true,
    imageFormat: 'png',
    jpegQuality: 100,
    x264Preset: 'slow',
    crf: 12,
    encodingMaxRate: null,
    encodingBufferSize: null,
    signature: '4k-lossless|2160p60|png|slow|crf12|unconstrained|stitchable1',
  },
};

const stitchableFfmpegOverride: FfmpegOverrideFn = ({args}) => {
  const idx = args.indexOf('libx264');
  if (idx === -1) return args;
  const next = [...args];
  next.splice(idx + 1, 0, '-x264-params', 'stitchable=1');
  return next;
};

function getMode(): RenderMode {
  const val = parseCliArg('--mode') ?? 'firstcut';
  if (val === 'master4k-high') return 'master4k-lossless';
  if (val === 'master4k-lossless') console.warn('[4K] 兼容旧命令。最终编码为高质量 H.264 CRF 12 + AAC，有损。');
  if (
    val === 'inspect-clip' ||
    val === 'benchmark' ||
    val === 'animatic' ||
    val === 'scene' ||
    val === 'firstcut' ||
    val === 'master4k-lite' ||
    val === 'master4k-lossless' ||
    val === 'clean'
  ) {
    return val;
  }
  throw new Error(
    `未知模式: ${val} (可选: inspect-clip | scene | firstcut | animatic | benchmark | master4k-lite | master4k-high | master4k-lossless | clean)`
  );
}

function getBenchmarkTarget(): SectionEncodeTier {
  const val = parseCliArg('--target') ?? 'master4k-lossless';
  if (val === 'master4k-high') return 'master4k-lossless';
  if (val === 'firstcut' || val === 'master4k-lite' || val === 'master4k-lossless') {
    return val;
  }
  throw new Error(`未知测速档位: ${val} (可选: firstcut | master4k-lite | master4k-high | master4k-lossless)`);
}

function formatDurationHuman(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  return `${Math.floor(rounded / 60)}m${String(rounded % 60).padStart(2, '0')}s`;
}

function validSlice(file: string) {
  if (!fs.existsSync(file) || !fs.existsSync(file + '.sha256')) return false;
  return fs.statSync(file).size > 256 && fs.readFileSync(file + '.sha256', 'utf8') === fileSha256(file);
}

// 以校验文件的修改时间记录实际使用，避免改动正在被其他任务读取的 MP4。
function touchSlice(file: string) {
  const now = new Date();
  const sha = file + '.sha256';
  try { if (fs.lstatSync(sha).isFile()) fs.utimesSync(sha, now, now); } catch { /* 不影响只读命中 */ }
}

type StoredSlice = {id: string; file: string; used: number; bytes: number};
function listSlices(dir: string) {
  const slices: StoredSlice[] = [];
  try {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const m = /^([^.]+)\.[a-f0-9]{16,24}\.mp4$/.exec(entry.name);
      if (!m || !entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      const video = fs.lstatSync(file, {throwIfNoEntry: false});
      const sha = fs.lstatSync(file + '.sha256', {throwIfNoEntry: false});
      if (video?.isFile() && sha?.isFile())
        slices.push({id: m[1], file, used: sha.mtimeMs, bytes: video.size});
    }
  } catch { return []; } // 无法完整列出历史时，本次不淘汰。
  return slices.sort((a, b) => a.used - b.used);
}

function changedInputs(previous: string | undefined, parts: Record<string, string>) {
  if (!previous) return '暂无缓存';
  try {
    const file = previous + '.parts.json';
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16 * 1024) return '输入指纹变化';
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    const changed = Object.keys(parts).filter(k => parts[k] !== old[k]);
    if (changed.length) return changed.join('、') + '变化';
  } catch { /* 无诊断记录的旧切片仍可复用 */ }
  return '输入指纹变化';
}

// 仅淘汰任务开始时已有的初剪历史。留出渲染所需空间，按最近使用顺序保留。
function queueHistoryTrim(dir: string, history: StoredSlice[], current: Map<string, string | undefined>, verified: Set<string>) {
  let budget = Math.min(2, Math.max(0, probeFreeDiskGB(dir) - 6)) * 1024 ** 3;
  const cutoff = Date.now() - 14 * 86_400_000;
  for (const {file, id, bytes, used} of history.reverse()) {
    if (used >= cutoff && bytes <= budget) { budget -= bytes; continue; }
    deferCleanup(() => {
      if (fs.lstatSync(file + '.sha256', {throwIfNoEntry: false})?.mtimeMs !== used) return;
      const release = tryLock(file + '.lock');
      if (!release) return;
      try {
        // 单段命令不能淘汰其他段最后的有效版本。只有面临淘汰才额外校验。
        const active = current.get(id);
        if (active && !verified.has(id)) {
          if (validSlice(active)) verified.add(id);
          else if (validSlice(file)) { verified.add(id); return; }
        }
        fs.rmSync(file, {force: true});
        fs.rmSync(file + '.sha256', {force: true});
        fs.rmSync(file + '.parts.json', {force: true});
      } finally { release(); }
    });
  }
}

export function cleanIntermediateArtifacts(rendersDir: string): string[] {
  const removed: string[] = [];
  if (!fs.existsSync(rendersDir)) return removed;

  for (const ent of fs.readdirSync(rendersDir, {withFileTypes: true})) {
    if (ent.name === '.gitkeep') continue;
    if (
      ent.name === '.cache' ||
      ent.name === 'revisions' ||
      ent.name.startsWith('.bench_') ||
      ent.name.startsWith('.concat_') ||
      ent.name.endsWith('.part.mp4') ||
      ent.name.endsWith('.mux.mp4')
    ) {
      fs.rmSync(path.join(rendersDir, ent.name), {recursive: true, force: true});
      removed.push(ent.name);
    }
  }
  return removed;
}

export interface WorkerBudget {
  targetBrowsers: number;
  tabsPerBrowser: number;
}

export interface WorkerPoolPlan {
  browsers: number;
  tabsPerBrowser: number;
}

export function computeWorkerBudget(
  is4K: boolean,
  env: EnvironmentReport
): WorkerBudget {
  const explicitBrowsers =
    parsePositiveInt(parseCliArg('--browsers')) ??
    parsePositiveInt(process.env.REMOTION_BROWSERS);
  const explicitTabs = parsePositiveInt(parseCliArg('--tabs'));

  const desiredTabs = is4K ? 2 : env.tier === 'CRITICAL' ? 2 : 3;
  const tabsPerBrowser =
    explicitTabs ?? Math.max(1, Math.min(desiredTabs, env.cpuThreads));

  const perBrowserMemGB = is4K ? 4.5 : 2.2;
  const memCap = Math.max(
    1,
    Math.floor((env.availMemGB - 2.5) / perBrowserMemGB)
  );
  const vramCap =
    env.freeVramGB !== null
      ? Math.max(1, Math.floor(env.freeVramGB / (is4K ? 2.5 : 1.2)))
      : Infinity;
  const cpuCap = Math.max(1, Math.floor(env.cpuThreads / Math.max(1, tabsPerBrowser)));

  const targetBrowsers =
    explicitBrowsers ??
    Math.max(1, Math.min(is4K ? 2 : 3, memCap, vramCap, cpuCap));

  return {targetBrowsers, tabsPerBrowser};
}

export function planWorkerPool(
  is4K: boolean,
  maxTasks: number,
  env: EnvironmentReport
): WorkerPoolPlan {
  const {targetBrowsers, tabsPerBrowser} = computeWorkerBudget(is4K, env);
  return {
    browsers: Math.max(1, Math.min(Math.max(1, maxTasks), targetBrowsers)),
    tabsPerBrowser,
  };
}

interface PendingSectionTask {
  sec: SectionSpec;
  parts: Record<string, string>;
  finalCachePath: string;
  partPath: string;
  chunkPaths: string[];
  totalChunks: number;
  completedChunks: number;
  startedAt: number | null;
}

interface RenderSubtask {
  parent: PendingSectionTask;
  chunkIndex: number;
  frameRange: [number, number] | null;
  expectedFrames: number;
  outputPath: string;
}

function buildRenderSubtasks(
  pending: PendingSectionTask[],
  targetBrowsers: number,
  cacheDir: string
): RenderSubtask[] {
  const subtasks: RenderSubtask[] = [];
  const fewPending = pending.length < targetBrowsers;
  const totalPendingFrames = pending.reduce(
    (sum, t) => sum + Math.max(1, t.sec.durationInFrames),
    0
  );
  const avgPerBrowser = totalPendingFrames / Math.max(1, targetBrowsers);

  for (const task of pending) {
    const dur = Math.max(1, task.sec.durationInFrames);
    const isOutlierLong =
      targetBrowsers > 1 && dur >= 900 && dur > avgPerBrowser * 1.15;

    let chunkCount = 1;
    if (fewPending && dur >= 360) {
      chunkCount = Math.max(1, Math.min(targetBrowsers, Math.floor(dur / 180)));
    } else if (isOutlierLong) {
      chunkCount = Math.max(
        2,
        Math.min(
          targetBrowsers,
          Math.ceil(dur / Math.max(300, avgPerBrowser)),
          Math.floor(dur / 300)
        )
      );
    }

    task.totalChunks = chunkCount;
    task.chunkPaths = [];

    if (chunkCount === 1) {
      subtasks.push({
        parent: task,
        chunkIndex: 0,
        frameRange: null,
        expectedFrames: dur,
        outputPath: task.partPath,
      });
    } else {
      for (let k = 0; k < chunkCount; k++) {
        const start = Math.floor((k * dur) / chunkCount);
        const end = Math.floor(((k + 1) * dur) / chunkCount) - 1;
        const chunkPath = path.join(cacheDir, `${task.sec.id}.${process.pid}.chunk_${k}.part.mp4`);
        task.chunkPaths.push(chunkPath);
        subtasks.push({
          parent: task,
          chunkIndex: k,
          frameRange: [start, end],
          expectedFrames: end - start + 1,
          outputPath: chunkPath,
        });
      }
    }
  }

  // LPT 降序派发：最长子任务优先出队，降低多浏览器尾波空转
  subtasks.sort(
    (a, b) =>
      b.expectedFrames - a.expectedFrames ||
      a.parent.sec.startFrame - b.parent.sec.startFrame ||
      a.chunkIndex - b.chunkIndex
  );
  return subtasks;
}

async function ensureSectionsRenderedToCache(
  sections: ReadonlyArray<SectionSpec>,
  profile: EncodingProfile,
  rendersDir: string,
  projectRoot: string,
  env: EnvironmentReport
): Promise<string[]> {
  const inputs = collectInputs(projectRoot);
  const cacheDir = path.join(rendersDir, '.cache', profile.tierName);
  fs.mkdirSync(cacheDir, {recursive: true});
  const metas = sections.map(sec => {
    const {key, parts} = inputs.sectionInfo(sec, profile.signature);
    return {sec, parts, fileName: `${sec.id}.${key}.mp4`};
  });
  const stored = listSlices(cacheDir);
  const last = new Map(stored.map(s => [s.id, s.file]));
  if (!profile.is4K && stored.length) {
    const current = new Map(SECTIONS_MANIFEST.map(sec => [sec.id, last.get(sec.id)]));
    for (const m of metas) current.set(m.sec.id, path.join(cacheDir, m.fileName));
    const history = stored.filter(s => current.get(s.id) !== s.file);
    if (history.length) queueHistoryTrim(cacheDir, history, current, new Set(metas.map(m => m.sec.id)));
  }
  const pending: PendingSectionTask[] = [];
  const restored: string[] = [];
  const misses = new Map<string, string[]>();
  const releases = new Map<string, () => void>();
  // 按相同顺序申请分段写入权。已核实的片段可以被多个任务同时读取。
  for (const {sec, parts, fileName} of [...metas].sort((a,b) => a.fileName.localeCompare(b.fileName))) {
    const finalCachePath = path.join(cacheDir, fileName);
    const previous = last.get(sec.id);
    while (!validSlice(finalCachePath)) {
      const unlock = tryLock(finalCachePath + '.lock');
      if (!unlock) { await delay(160); continue; }
      if (validSlice(finalCachePath)) { unlock(); break; }
      const corrupt = fs.existsSync(finalCachePath);
      if (corrupt) console.warn('[Cache] 切片摘要不符，重新渲染', sec.id);
      const reason = corrupt ? '校验失败' : changedInputs(previous, parts);
      if (!misses.has(reason)) misses.set(reason, []);
      misses.get(reason)!.push(sec.id);
      releases.set(sec.id, unlock);
      pending.push({sec, parts, finalCachePath, partPath: `${finalCachePath}.${process.pid}.part.mp4`,
        chunkPaths: [], totalChunks: 1, completedChunks: 0, startedAt: null});
      break;
    }
    if (!releases.has(sec.id)) {
      touchSlice(finalCachePath);
      if (previous && previous !== finalCachePath && stored.some(s => s.file === finalCachePath)) restored.push(sec.id);
    }
  }
  if (misses.size || restored.length) {
    const details = [...misses].map(([why, ids]) => `${ids.join('、')}（${why}）`);
    console.log(`[Cache] ${profile.tierName} 命中 ${metas.length - pending.length}/${metas.length}` +
      (restored.length ? ` | 历史命中 ${restored.join('、')}` : '') +
      (details.length ? ` | 重算 ${details.join('、')}` : ''));
  }

  if (pending.length === 0) {
    console.log(
      `[Cache Hit] ${profile.tierName} 全部 ${metas.length} 段指纹命中，跳过打包与浏览器启动，直接无损合流！`
    );
    return metas.map((m) => path.join(cacheDir, m.fileName));
  }

  const serveUrl = await ensureRemotionBundle(projectRoot, inputs);
  const budget = computeWorkerBudget(profile.is4K, env);
  const subtasks = buildRenderSubtasks(pending, budget.targetBrowsers, cacheDir);
  const actualBrowsers = Math.max(1, Math.min(subtasks.length, budget.targetBrowsers));
  const tabsPerBrowser = budget.tabsPerBrowser;

  console.log(
    `[Render:${profile.tierName}] 待渲=${pending.length}/${metas.length}${subtasks.length > pending.length ? ` (分片子任务=${subtasks.length})` : ''} | RAM=${env.availMemGB}GB | 磁盘=${env.freeDiskGB}GB${env.freeVramGB !== null ? ` | VRAM=${env.freeVramGB}GB` : ''} | 工作池=${actualBrowsers}×${tabsPerBrowser}`
  );

  const engine = await import('./runtime');
  const baseChromiumOptions = engine.resolveChromiumOptions();
  const browserOpts: BrowserOptions = {
    chromiumOptions: baseChromiumOptions,
    forceDeviceScaleFactor: profile.scale,
  };
  const primary = await engine.openResilientBrowser(browserOpts);
  const workerSessions: Array<{
    browser: BrowserHandle;
    browserExecutable: string | null;
    chromiumOptions: ChromiumOptions;
  }> = [
    {
      browser: primary.browser,
      browserExecutable: primary.browserExecutable,
      chromiumOptions: baseChromiumOptions,
    },
  ];
  const workerOpts: BrowserOptions = primary.browserExecutable
    ? {...browserOpts, browserExecutable: primary.browserExecutable}
    : browserOpts;

  try {
    if (actualBrowsers > 1) {
      const extras = await Promise.all(
        Array.from({length: actualBrowsers - 1}, () => engine.openResilientBrowser(workerOpts))
      );
      for (const ex of extras) {
        workerSessions.push({
          browser: ex.browser,
          browserExecutable: ex.browserExecutable,
          chromiumOptions: baseChromiumOptions,
        });
      }
    }

    let cursor = 0;

    const finalizeParentTask = (parent: PendingSectionTask) => {
      const {sec} = parent;
      if (parent.totalChunks > 1) {
        try {
          concatVideoSlicesLossless(
            parent.chunkPaths,
            cacheDir,
            parent.partPath,
            projectRoot
          );
          const mergedCheck = verifyMediaContainer({
            filePath: parent.partPath,
            expectedFrames: sec.durationInFrames,
            expectAudio: false,
            projectRoot,
          });
          if (!mergedCheck.ok) {
            if (fs.existsSync(parent.partPath)) fs.rmSync(parent.partPath, {force: true});
            throw new Error(
              `段落 "${sec.id}" 分片合流校验失败:\n  ${mergedCheck.errors.join('\n  ')}`
            );
          }
        } finally {
          for (const cp of parent.chunkPaths) {
            if (fs.existsSync(cp)) fs.rmSync(cp, {force: true});
          }
        }
      }

      const sha = fileSha256(parent.partPath);
      fs.renameSync(parent.partPath, parent.finalCachePath);
      try { fs.writeFileSync(parent.finalCachePath + '.parts.json', JSON.stringify(parent.parts), {flag: 'wx'}); }
      catch { /* 诊断旁注不参与命中判定 */ }
      fs.writeFileSync(parent.finalCachePath + '.sha256', sha);
      releases.get(sec.id)?.();
      const secElapsed = Math.max(0.1, (Date.now() - (parent.startedAt ?? Date.now())) / 1000);
      const chunkNote = parent.totalChunks > 1 ? `, ${parent.totalChunks}片并发拼合` : '';
      console.log(
        `  [Locked] ${sec.id} (${sec.durationInFrames}f @ ${(sec.durationInFrames / secElapsed).toFixed(1)} fps${chunkNote})`
      );
    };

    const renderSubtask = async (
      subtask: RenderSubtask,
      worker: {
        browser: BrowserHandle;
        browserExecutable: string | null;
        chromiumOptions: ChromiumOptions;
      },
      compCache: Map<string, Awaited<ReturnType<typeof engine.selectComposition>>>,
      concurrency: number
    ) => {
      const {parent} = subtask;
      const {sec} = parent;
      if (parent.startedAt === null) parent.startedAt = Date.now();

      const inputProps = {
        sceneId: sec.id,
        sectionStartFrame: sec.startFrame,
        sectionDurationInFrames: sec.durationInFrames,
        withMasterAudio: false,
      };

      let comp = compCache.get(sec.id);
      if (!comp) {
        comp = await engine.selectComposition({
          serveUrl,
          id: `Scene-${sec.id}`,
          inputProps,
          puppeteerInstance: worker.browser,
          browserExecutable: worker.browserExecutable ?? undefined,
          chromiumOptions: worker.chromiumOptions,
        });
        compCache.set(sec.id, comp);
      }

      await engine.renderMedia({
        composition: comp,
        serveUrl,
        codec: 'h264',
        imageFormat: profile.imageFormat,
        ...(profile.imageFormat === 'jpeg' ? {jpegQuality: profile.jpegQuality} : {}),
        pixelFormat: 'yuv420p',
        x264Preset: profile.x264Preset,
        crf: profile.crf,
        ...(profile.encodingMaxRate
          ? {
              encodingMaxRate: profile.encodingMaxRate,
              encodingBufferSize: profile.encodingBufferSize ?? undefined,
            }
          : {}),
        ...(subtask.frameRange ? {frameRange: subtask.frameRange} : {}),
        ffmpegOverride: stitchableFfmpegOverride,
        muted: true,
        scale: profile.scale,
        concurrency,
        inputProps,
        outputLocation: subtask.outputPath,
        puppeteerInstance: worker.browser,
        browserExecutable: worker.browserExecutable ?? undefined,
        chromiumOptions: worker.chromiumOptions,
      });

      const check = verifyMediaContainer({
        filePath: subtask.outputPath,
        expectedFrames: subtask.expectedFrames,
        expectAudio: false,
        projectRoot,
      });
      if (!check.ok) {
        if (fs.existsSync(subtask.outputPath)) fs.rmSync(subtask.outputPath, {force: true});
        const label =
          parent.totalChunks > 1
            ? `段落 "${sec.id}" 子片 #${subtask.chunkIndex + 1}/${parent.totalChunks}`
            : `段落 "${sec.id}"`;
        throw new Error(`${label} 容器校验失败:\n  ${check.errors.join('\n  ')}`);
      }
    };

    await Promise.all(
      workerSessions.map(async (worker) => {
        const compCache = new Map<string, Awaited<ReturnType<typeof engine.selectComposition>>>();
        while (cursor < subtasks.length) {
          const subtask = subtasks[cursor++];
          try {
            await renderSubtask(subtask, worker, compCache, tabsPerBrowser);
          } catch (err) {
            if (engine.isSandboxLaunchBlocked(err)) {
              console.error(engine.formatBrowserCrashAdvice(err));
              throw err;
            }
            if (engine.isBrowserCrashError(err)) {
              const label = `段落 "${subtask.parent.sec.id}"${subtask.parent.totalChunks > 1 ? ` 子片 #${subtask.chunkIndex + 1}` : ''}`;
              console.warn(
                `[Self-Heal] ${label} 发生浏览器/GPU 崩溃，销毁旧浏览器并切换 gl=swangle + 单 Tab 重试一次...`
              );
              await worker.browser.close(true, 'info', false).catch(() => undefined);
              const nextOpts: ChromiumOptions = {
                ...worker.chromiumOptions,
                gl: 'swangle',
              };
              const fresh = await engine.openResilientBrowser({
                chromiumOptions: nextOpts,
                forceDeviceScaleFactor: profile.scale,
                browserExecutable: worker.browserExecutable ?? undefined,
              });
              worker.browser = fresh.browser;
              worker.browserExecutable = fresh.browserExecutable;
              worker.chromiumOptions = nextOpts;
              compCache.clear();
              await renderSubtask(subtask, worker, compCache, 1);
            } else if (tabsPerBrowser > 1) {
              console.warn(
                `[Retry 1-Tab] 段落 "${subtask.parent.sec.id}"${subtask.parent.totalChunks > 1 ? ` 子片 #${subtask.chunkIndex + 1}` : ''} 多 Tab 异常，降级单 Tab 重试...`
              );
              await renderSubtask(subtask, worker, compCache, 1);
            } else {
              throw err;
            }
          }
          subtask.parent.completedChunks += 1;
          if (subtask.parent.completedChunks === subtask.parent.totalChunks) {
            finalizeParentTask(subtask.parent);
          }
        }
      })
    );
  } finally {
    await Promise.all(
      workerSessions.map((w) => w.browser.close(true, 'info', false).catch(() => undefined))
    );
    await engine.closeAllManagedBrowsers();
    for (const p of pending) {
      releases.get(p.sec.id)?.();
      for (const cp of p.chunkPaths) {
        if (fs.existsSync(cp)) fs.rmSync(cp, {force: true});
      }
      if (fs.existsSync(p.partPath)) fs.rmSync(p.partPath, {force: true});
    }
  }

  return metas.map((m) => path.join(cacheDir, m.fileName));
}

function findPeakFrame(totalFrames: number): number {
  const upper = Math.max(1, totalFrames);
  let best = Math.floor(upper / 2);
  let bestScore = -1;
  for (let gf = 0; gf < upper; gf++) {
    const score =
      (audioEnvelopes.kick[gf] ?? 0) +
      (audioEnvelopes.snare[gf] ?? 0) +
      (audioEnvelopes.vocal[gf] ?? 0) +
      (audioEnvelopes.accompaniment[gf] ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = gf;
    }
  }
  return best;
}

async function runBenchmark(
  serveUrl: string,
  rendersDir: string,
  env: EnvironmentReport
) {
  const engine = await import('./runtime');
  const target = getBenchmarkTarget();
  const profile = ENCODING_PROFILES[target];
  const plan = planWorkerPool(profile.is4K, SECTIONS_MANIFEST.length, env);
  const chromiumOptions = engine.resolveChromiumOptions();

  const session = await engine.openResilientBrowser({
    chromiumOptions,
    forceDeviceScaleFactor: profile.scale,
  });
  const benchTmp = path.join(rendersDir, `.bench_${target}_${process.pid}.mp4`);

  try {
    const silentProps = {withMasterAudio: false};
    const comp = await engine.selectComposition({
      serveUrl,
      id: 'Full-PV',
      inputProps: silentProps,
      puppeteerInstance: session.browser,
      browserExecutable: session.browserExecutable ?? undefined,
      chromiumOptions,
    });
    const totalFrames = comp.durationInFrames;
    const warm = Math.min(plan.tabsPerBrowser, Math.max(1, Math.floor(totalFrames / 4)));
    const totalSample = Math.min(totalFrames, warm + 45);
    const peak = findPeakFrame(totalFrames);
    const start = Math.max(
      0,
      Math.min(totalFrames - totalSample, peak - Math.floor(totalSample / 2))
    );
    const end = start + totalSample - 1;

    const tAll0 = performance.now();
    let tSteady0: number | null = null;
    let warmDone = 0;

    await engine.renderMedia({
      composition: comp,
      serveUrl,
      codec: 'h264',
      imageFormat: profile.imageFormat,
      ...(profile.imageFormat === 'jpeg' ? {jpegQuality: profile.jpegQuality} : {}),
      pixelFormat: 'yuv420p',
      x264Preset: profile.x264Preset,
      crf: profile.crf,
      ...(profile.encodingMaxRate
        ? {
            encodingMaxRate: profile.encodingMaxRate,
            encodingBufferSize: profile.encodingBufferSize ?? undefined,
          }
        : {}),
      frameRange: [start, end],
      muted: true,
      scale: profile.scale,
      concurrency: plan.tabsPerBrowser,
      inputProps: silentProps,
      outputLocation: benchTmp,
      puppeteerInstance: session.browser,
      browserExecutable: session.browserExecutable ?? undefined,
      chromiumOptions,
      onProgress: ({renderedFrames}) => {
        if (tSteady0 === null && renderedFrames >= warm) {
          tSteady0 = performance.now();
          warmDone = renderedFrames;
        }
      },
    });

    const tEnd = performance.now();
    const steadyFrames = totalSample - warmDone;
    const steadySec =
      tSteady0 !== null && steadyFrames >= 10
        ? Math.max(0.05, (tEnd - tSteady0) / 1000)
        : Math.max(0.05, (tEnd - tAll0) / 1000);
    const singleFps =
      (tSteady0 !== null && steadyFrames >= 10 ? steadyFrames : totalSample) / steadySec;
    const estSingleSec = totalFrames / Math.max(0.1, singleFps);

    let conservativeMultiFactor = 1.0;
    let multiBrowserNote = '单浏览器模式（1.0x）。';
    if (plan.browsers > 1) {
      if (profile.is4K && env.freeVramGB === null) {
        conservativeMultiFactor = 1.0;
        multiBrowserNote =
          '4K 无独显/共享显存场景易受核显带宽封顶，多浏览器实际加速可能接近 1.0x，已按单浏览器保守估算。';
      } else if (profile.is4K) {
        conservativeMultiFactor = 1 + (plan.browsers - 1) * 0.4;
        multiBrowserNote = `4K 独显多浏览器按保守系数 ${conservativeMultiFactor.toFixed(1)}x 估算（视具体着色/模糊负载浮动）。`;
      } else {
        conservativeMultiFactor = 1 + (plan.browsers - 1) * 0.5;
        multiBrowserNote = `1080p ${plan.browsers} 浏览器按保守下界 ${conservativeMultiFactor.toFixed(1)}x 估算（轻载/3D 场景实际可达更高倍速）。`;
      }
    }

    const estConservativeSec = estSingleSec / conservativeMultiFactor;
    const suggestCloudGpu =
      estConservativeSec >= 900 ||
      env.tier === 'CRITICAL' ||
      (profile.is4K && env.freeVramGB !== null && env.freeVramGB < 3.0);

    console.log(
      '[Benchmark Report]',
      JSON.stringify(
        {
          target,
          resolution: profile.is4K ? '3840x2160' : '1920x1080',
          steadySingleBrowserFps: Number(singleFps.toFixed(2)),
          recommendedWorkerPool: plan,
          estimatedSingleBrowserHuman: formatDurationHuman(estSingleSec),
          estimatedFullRenderHuman: formatDurationHuman(estConservativeSec),
          conservativeMultiFactor: Number(conservativeMultiFactor.toFixed(2)),
          multiBrowserNote,
          suggestCloudGpu,
          environment: env,
        },
        null,
        2
      )
    );
  } finally {
    await session.browser.close(true, 'info', false).catch(() => undefined);
    await engine.closeAllManagedBrowsers();
    if (fs.existsSync(benchTmp)) fs.rmSync(benchTmp, {force: true});
  }
}

/**
 * 计算 everyNthFrame=2 下的精确输出帧数（严格匹配 Remotion ensure-frames-in-order.js）：
 * 当 start 为偶数时，[start, end] 中所有偶数帧个数恒为 floor(end/2) - ceil(start/2) + 1。
 */
export function computeEvery2ndFrameCount(start: number, end: number): number {
  if (end < start) return 0;
  return Math.floor(end / 2) - Math.ceil(start / 2) + 1;
}

/**
 * 将 [0, totalFrames - 1] 按严格偶数起帧边界划分为多浏览器并发灰模分片，
 * 彻底规避 Remotion everyNthFrame=2 遇奇数起帧导致的 ensure-frames-in-order.js 永久死锁。
 */
export function buildEvenStartChunks(
  totalFrames: number,
  targetChunks: number
): Array<{start: number; end: number; expectedFrames: number}> {
  if (totalFrames <= 0) return [];
  const safeChunks = Math.max(1, Math.min(targetChunks, Math.floor(totalFrames / 360)));
  if (safeChunks <= 1) {
    return [
      {
        start: 0,
        end: totalFrames - 1,
        expectedFrames: computeEvery2ndFrameCount(0, totalFrames - 1),
      },
    ];
  }

  const starts: number[] = [0];
  for (let k = 1; k < safeChunks; k++) {
    const raw = Math.floor((k * totalFrames) / safeChunks);
    const evenStart = raw - (raw % 2);
    if (evenStart > starts[starts.length - 1] && evenStart < totalFrames) {
      starts.push(evenStart);
    }
  }

  return starts.map((start, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1] - 1 : totalFrames - 1;
    return {
      start,
      end,
      expectedFrames: computeEvery2ndFrameCount(start, end),
    };
  });
}

async function runAnimaticRender(
  serveUrl: string,
  masterWav: string,
  rendersDir: string,
  projectRoot: string,
  env: EnvironmentReport
) {
  const engine = await import('./runtime');
  const scale = 2 / 3;
  const everyNthFrame = 2;
  const budget = computeWorkerBudget(false, env);
  const outPath = path.join(rendersDir, 'animatic_preview.mp4');
  reserveOutput(outPath);
  const inputProps = {withMasterAudio: false, showDebugHud: true};

  const executeAnimaticPass = async (
    chromiumOptions: ChromiumOptions,
    maxBrowsers: number,
    tabsPerBrowser: number
  ) => {
    const browserOpts: BrowserOptions = {
      chromiumOptions,
      forceDeviceScaleFactor: scale,
    };
    const primary = await engine.openResilientBrowser(browserOpts);
    const sessions: OpenedBrowserSession[] = [primary];
    const chunkFiles: string[] = [];

    try {
      const comp = await engine.selectComposition({
        serveUrl,
        id: 'Animatic-Full',
        inputProps,
        puppeteerInstance: primary.browser,
        browserExecutable: primary.browserExecutable ?? undefined,
        chromiumOptions,
      });

      const totalFrames = comp.durationInFrames;
      const expectedAnimaticFrames = computeEvery2ndFrameCount(0, totalFrames - 1);
      const chunks =
        totalFrames >= 720 && maxBrowsers > 1
          ? buildEvenStartChunks(totalFrames, maxBrowsers)
          : [{start: 0, end: totalFrames - 1, expectedFrames: expectedAnimaticFrames}];

      const actualBrowsers = Math.min(chunks.length, maxBrowsers);
      if (actualBrowsers > 1) {
        const extraOpts: BrowserOptions = primary.browserExecutable
          ? {...browserOpts, browserExecutable: primary.browserExecutable}
          : browserOpts;
        const extras = await Promise.all(
          Array.from({length: actualBrowsers - 1}, () => engine.openResilientBrowser(extraOpts))
        );
        sessions.push(...extras);
      }

      console.log(
        `[Animatic] 720p30 全曲灰模 | 总帧=${totalFrames} (输出=${expectedAnimaticFrames}f) | 分片=${chunks.length} | 工作池=${actualBrowsers}×${tabsPerBrowser}`
      );

      for (let i = 0; i < chunks.length; i++) {
        chunkFiles.push(path.join(rendersDir, `.animatic.${process.pid}.chunk_${i}.part.mp4`));
      }

      let cursor = 0;
      await Promise.all(
        sessions.map(async (sess) => {
          while (cursor < chunks.length) {
            const idx = cursor++;
            const chunk = chunks[idx];
            const outPart = chunkFiles[idx];
            await engine.renderMedia({
              composition: comp,
              serveUrl,
              codec: 'h264',
              imageFormat: 'jpeg',
              jpegQuality: 90,
              pixelFormat: 'yuv420p',
              x264Preset: 'veryfast',
              crf: 25,
              everyNthFrame,
              ...(chunks.length > 1 ? {frameRange: [chunk.start, chunk.end]} : {}),
              ffmpegOverride: stitchableFfmpegOverride,
              muted: true,
              scale,
              concurrency: tabsPerBrowser,
              inputProps,
              outputLocation: outPart,
              puppeteerInstance: sess.browser,
              browserExecutable: sess.browserExecutable ?? undefined,
              chromiumOptions,
            });
            const partCheck = verifyMediaContainer({
              filePath: outPart,
              expectedFrames: chunk.expectedFrames,
              expectAudio: false,
              projectRoot,
            });
            if (!partCheck.ok) {
              throw new Error(
                `灰模分片 #${idx + 1}/${chunks.length} 校验失败:\n  ${partCheck.errors.join('\n  ')}`
              );
            }
          }
        })
      );

      const check = muxSlicesWithMasterAudio(
        chunkFiles, rendersDir, masterWav, outPath,
        {frames: expectedAnimaticFrames, fps: 30, scale, audioFrames: totalFrames},
        0, undefined, '192k', projectRoot
      );
      console.log(
        `[Animatic OK] 720p30 灰模已输出 (${check.actualFrames}f @ 30fps, ${chunks.length}片) -> ${outPath}`
      );
    } finally {
      await Promise.all(
        sessions.map((s) => s.browser.close(true, 'info', false).catch(() => undefined))
      );
      await engine.closeAllManagedBrowsers();
      for (const fp of chunkFiles) {
        if (fs.existsSync(fp)) fs.rmSync(fp, {force: true});
      }
    }
  };

  const baseChromiumOpts = engine.resolveChromiumOptions();
  try {
    await executeAnimaticPass(baseChromiumOpts, budget.targetBrowsers, budget.tabsPerBrowser);
  } catch (err) {
    if (engine.isSandboxLaunchBlocked(err)) {
      console.error(engine.formatBrowserCrashAdvice(err));
      throw err;
    }
    if (engine.isBrowserCrashError(err) && baseChromiumOpts.gl !== 'swangle') {
      console.warn(
        '[Animatic Self-Heal] 灰模渲染捕获浏览器崩溃，销毁旧实例并切 gl=swangle + 单浏览器重试一次...'
      );
      await engine.closeAllManagedBrowsers();
      await executeAnimaticPass({...baseChromiumOpts, gl: 'swangle'}, 1, 1);
    } else {
      throw err;
    }
  }
}

export function parseEvenAlignedRange(
  rawRange: string | undefined,
  durationInFrames: number
): {start: number; end: number; expectedFrames: number; explicit: boolean} {
  const maxFrame = Math.max(0, durationInFrames - 1);
  if (!rawRange) {
    return {
      start: 0,
      end: maxFrame,
      expectedFrames: computeEvery2ndFrameCount(0, maxFrame),
      explicit: false,
    };
  }
  const m = rawRange.trim().match(/^(\d+)\s*[-–:]\s*(\d+)$/);
  if (!m) {
    throw new Error(`非法 --range 参数 "${rawRange}"，格式应为 <start>-<end>（例如 100-300）。`);
  }
  const rawStart = Number.parseInt(m[1], 10);
  const rawEnd = Number.parseInt(m[2], 10);
  const clampedStart = Math.max(0, Math.min(maxFrame, Math.min(rawStart, rawEnd)));
  const clampedEnd = Math.max(clampedStart, Math.min(maxFrame, Math.max(rawStart, rawEnd)));
  // 强制偶数起帧对齐，彻底杜绝 Remotion everyNthFrame=2 奇数起帧死锁
  const snappedStart = clampedStart - (clampedStart % 2);
  const snappedEnd = Math.max(snappedStart, clampedEnd);
  return {
    start: snappedStart,
    end: snappedEnd,
    expectedFrames: computeEvery2ndFrameCount(snappedStart, snappedEnd),
    explicit: true,
  };
}

/**
 * 可选轻量 540p30 有声动态短片（--mode inspect-clip）：
 * - 命中 firstcut 缓存时 <1s 纯 FFmpeg 精准抽偶数帧缩放合流；
 * - 未命中缓存时单浏览器轻量快渲（scale=0.5, everyNthFrame=2, CRF 26 + AAC 96k）。
 */
async function runInspectClip(options: {
  sceneIds: string[];
  rawRange: string | undefined;
  masterWav: string;
  rendersDir: string;
  projectRoot: string;
}) {
  const {sceneIds, rawRange, masterWav, rendersDir, projectRoot} = options;
  const qaDir = path.join(projectRoot, '_work', 'qa_sheets');
  fs.mkdirSync(qaDir, {recursive: true});

  const firstcutProfile = ENCODING_PROFILES.firstcut;
  const firstcutCacheDir = path.join(rendersDir, '.cache', firstcutProfile.tierName);
  const inputs = collectInputs(projectRoot);
  const ffmpegBin = resolveFfmpegBinary(projectRoot);
  const clipW = Math.max(2, Math.round((STAGE_WIDTH * 0.5) / 2) * 2);
  const clipH = Math.max(2, Math.round((STAGE_HEIGHT * 0.5) / 2) * 2);

  interface ClipJob {
    sec: SectionSpec;
    range: {start: number; end: number; expectedFrames: number; explicit: boolean};
    outPath: string;
    cachedFirstcutPath: string | null;
  }

  const jobs: ClipJob[] = [];
  for (const id of sceneIds) {
    const sec = SECTIONS_MANIFEST.find((s) => s.id === id);
    if (!sec) throw new Error(`在 SECTIONS_MANIFEST 未找到段落: ${id}`);
    const range = parseEvenAlignedRange(rawRange, sec.durationInFrames);
    const suffix = range.explicit ? `_${range.start}_${range.end}` : '';
    const outPath = path.join(qaDir, `${sec.id}${suffix}_clip.mp4`);
    reserveOutput(outPath);
    const hash = inputs.sectionKey(sec, firstcutProfile.signature);
    const candidate = path.join(firstcutCacheDir, `${sec.id}.${hash}.mp4`);
    jobs.push({
      sec,
      range,
      outPath,
      cachedFirstcutPath: validSlice(candidate) ? candidate : null,
    });
  }

  const uncachedJobs: ClipJob[] = [];
  for (const job of jobs) {
    if (!job.cachedFirstcutPath) {
      uncachedJobs.push(job);
      continue;
    }

    const videoOffsetSec = job.range.start / STAGE_FPS;
    const audioOffsetSec = (job.sec.startFrame + job.range.start) / STAGE_FPS;
    const audioDurSec = (job.range.end - job.range.start + 1) / STAGE_FPS;
    // Remotion 内置极简 FFmpeg 仅编入 scale/concat 等核心滤镜（不含 select/setpts），
    // 60→30 fps 固定帧率时显式丢弃半帧，避免 -r 默认保留片头相邻帧。
    const args = [
      '-v', 'error', '-y',
      ...(videoOffsetSec > 0 ? ['-ss', videoOffsetSec.toFixed(9)] : []),
      '-i', job.cachedFirstcutPath,
      ...(audioOffsetSec > 0 ? ['-ss', audioOffsetSec.toFixed(9)] : []),
      '-t', audioDurSec.toFixed(9),
      '-i', masterWav,
      '-map', '0:v:0', '-map', '1:a:0',
      '-vf', `scale=${clipW}:${clipH}`,
      '-r', '30', '-fps_mode', 'cfr', '-frame_drop_threshold', '0.25',
      '-frames:v', String(job.range.expectedFrames),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
    ];
    try {
      publishVideo(ffmpegBin, args, job.outPath, {
        frames: job.range.expectedFrames, fps: 30, scale: 0.5,
        audioFrames: job.range.end - job.range.start + 1,
      });
    } catch (err) {
      console.warn('[Inspect Clip] 缓存快切失败，重新渲染', err);
      uncachedJobs.push(job);
      continue;
    }
    touchSlice(job.cachedFirstcutPath);
    console.log(
      `[Inspect Clip Cache Hit] ${job.sec.id} [${job.range.start}–${job.range.end}] (${job.range.expectedFrames}f @ 30fps, ${clipW}×${clipH}) -> ${job.outPath}`
    );
  }

  if (uncachedJobs.length === 0) return;

  const env = probeSystemEnvironment(projectRoot);
  const serveUrl = await ensureRemotionBundle(projectRoot, inputs);
  const plan = planWorkerPool(false, 1, env);
  const engine = await import('./runtime');
  const scale = 0.5;

  const renderUncachedPass = async (
    chromiumOptions: ChromiumOptions,
    concurrency: number
  ) => {
    const session = await engine.openResilientBrowser({
      chromiumOptions,
      forceDeviceScaleFactor: scale,
    });
    const partFiles: string[] = [];
    try {
      for (const job of uncachedJobs) {
        const inputProps = {
          sceneId: job.sec.id,
          sectionStartFrame: job.sec.startFrame,
          sectionDurationInFrames: job.sec.durationInFrames,
          withMasterAudio: false,
        };
        const comp = await engine.selectComposition({
          serveUrl,
          id: `Scene-${job.sec.id}`,
          inputProps,
          puppeteerInstance: session.browser,
          browserExecutable: session.browserExecutable ?? undefined,
          chromiumOptions,
        });
        const silentPart = path.join(
          rendersDir,
          `.clip_${job.sec.id}_${job.range.start}_${job.range.end}_${process.pid}.part.mp4`
        );
        partFiles.push(silentPart);

        await engine.renderMedia({
          composition: comp,
          serveUrl,
          codec: 'h264',
          imageFormat: 'jpeg',
          jpegQuality: 85,
          pixelFormat: 'yuv420p',
          x264Preset: 'veryfast',
          crf: 26,
          everyNthFrame: 2,
          frameRange: [job.range.start, job.range.end],
          muted: true,
          scale,
          concurrency,
          inputProps,
          outputLocation: silentPart,
          puppeteerInstance: session.browser,
          browserExecutable: session.browserExecutable ?? undefined,
          chromiumOptions,
        });

        const audioFrames = job.range.end - job.range.start + 1;
        const check = muxSlicesWithMasterAudio(
          [silentPart], rendersDir, masterWav, job.outPath,
          {frames: job.range.expectedFrames, fps: 30, scale, audioFrames},
          (job.sec.startFrame + job.range.start) / STAGE_FPS, audioFrames / STAGE_FPS,
          '96k', projectRoot
        );
        console.log(
          `[Inspect Clip OK] ${job.sec.id} [${job.range.start}–${job.range.end}] (${check.actualFrames}f @ 30fps, ${clipW}×${clipH}) -> ${job.outPath}`
        );
      }
    } finally {
      await session.browser.close(true, 'info', false).catch(() => undefined);
      await engine.closeAllManagedBrowsers();
      for (const fp of partFiles) {
        if (fs.existsSync(fp)) fs.rmSync(fp, {force: true});
      }
    }
  };

  const baseOpts = engine.resolveChromiumOptions();
  try {
    await renderUncachedPass(baseOpts, plan.tabsPerBrowser);
  } catch (err) {
    if (engine.isSandboxLaunchBlocked(err)) {
      console.error(engine.formatBrowserCrashAdvice(err));
      throw err;
    }
    if (engine.isBrowserCrashError(err) && baseOpts.gl !== 'swangle') {
      console.warn(
        '[Inspect Clip Self-Heal] 捕获浏览器崩溃，切 gl=swangle + 单 Tab 重试一次...'
      );
      await engine.closeAllManagedBrowsers();
      await renderUncachedPass({...baseOpts, gl: 'swangle'}, 1);
    } else {
      throw err;
    }
  }
}

async function main() {
  const mode = getMode();
  const projectRoot = process.cwd();
  const rendersDir = path.join(projectRoot, '_work', 'renders');
  fs.mkdirSync(rendersDir, {recursive: true});

  if (mode === 'clean') {
    const removed = cleanIntermediateArtifacts(rendersDir);
    console.log(
      removed.length > 0
        ? `[Clean OK] 已清理中间缓存 (${removed.join(', ')})，正式成片与源码完整保留。`
        : '[Clean OK] 当前无残留缓存。'
    );
    return;
  }


  const allowPartial = process.argv.includes('--allow-partial');
  const keepCache = process.argv.includes('--keep-cache');
  const isAll = process.argv.includes('--all');
  const targetSceneArg = parseCliArg('--scene');
  const tagArg = parseCliArg('--tag');
  const rawRange = parseCliArg('--range');

  if (mode === 'inspect-clip') {
    const clipSceneIds = isAll
      ? SECTIONS_MANIFEST.filter((s) => Boolean(SCENE_REGISTRY[s.id])).map((s) => s.id)
      : targetSceneArg
      ? targetSceneArg
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (clipSceneIds.length === 0) {
      console.error(
        '用法: npm run inspect:clip -- --scene <id1[,id2,...]> [--range start-end]\n      npm run inspect:clip -- --all'
      );
      process.exit(1);
    }
    for (const id of clipSceneIds) {
      const pre = runPreflight({
        projectRoot,
        stage: 'scene',
        targetSceneId: id,
        allowPartial,
        logReport: true,
      });
      if (pre.errors.length > 0) {
        console.error(`[Blocked] 段落 "${id}" Preflight 检出 ${pre.errors.length} 项阻断错误。`);
        process.exit(1);
      }
    }
    const masterWav = path.join(projectRoot, 'public', 'audio', 'master.wav');
    if (!fs.existsSync(masterWav)) {
      console.error('[Blocked] 缺少 public/audio/master.wav，请先运行 npm run bootstrap。');
      process.exit(1);
    }
    await runInspectClip({
      sceneIds: clipSceneIds,
      rawRange,
      masterWav,
      rendersDir,
      projectRoot,
    });
    return;
  }

  if (mode === 'scene' && !targetSceneArg) {
    console.error('用法: npm run render:scene -- --scene <sceneId> [--tag v2]');
    process.exit(1);
  }

  const draft = mode === 'firstcut' && allowPartial;
  const preflightStage = mode === 'animatic' ? 'graybox' : mode === 'scene' ? 'scene'
    : draft || mode === 'benchmark' ? 'draft' : 'full';
  const preflight = runPreflight({
    projectRoot,
    stage: preflightStage,
    targetSceneId: targetSceneArg,
    allowPartial,
    logReport: true,
  });
  if (preflight.errors.length > 0) {
    console.error(`[Blocked] Preflight 检出 ${preflight.errors.length} 项阻断错误。`);
    process.exit(1);
  }

  const env = probeSystemEnvironment(projectRoot);
  if (env.tier !== 'OK') console.warn(`[Capacity ${env.tier}] ${env.advice}`);

  if (mode === 'benchmark') {
    const serveUrl = await ensureRemotionBundle(projectRoot);
    await runBenchmark(serveUrl, rendersDir, env);
    return;
  }

  const masterWav = path.join(projectRoot, 'public', 'audio', 'master.wav');
  if (!fs.existsSync(masterWav)) {
    console.error('[Blocked] 缺少 public/audio/master.wav，请先运行 npm run bootstrap。');
    process.exit(1);
  }

  if (mode === 'animatic') {
    const serveUrl = await ensureRemotionBundle(projectRoot);
    await runAnimaticRender(serveUrl, masterWav, rendersDir, projectRoot, env);
    return;
  }

  if (mode === 'scene') {
    const sec = SECTIONS_MANIFEST.find((s) => s.id === targetSceneArg);
    if (!sec) throw new Error(`在 SECTIONS_MANIFEST 未找到段落: ${targetSceneArg ?? ''}`);

    const [slicePath] = await ensureSectionsRenderedToCache(
      [sec],
      ENCODING_PROFILES.firstcut,
      rendersDir,
      projectRoot,
      env
    );

    const suffix = tagArg ? `_${tagArg.replace(/[^a-zA-Z0-9_-]/g, '')}` : '';
    const prefix = SCENE_REGISTRY[sec.id] ? 'scene' : 'partial_scene';
    const outPath = path.join(rendersDir, `${prefix}_${sec.id}${suffix}.mp4`);
    reserveOutput(outPath);
    const check = muxSlicesWithMasterAudio(
      [slicePath], rendersDir, masterWav, outPath,
      {frames: sec.durationInFrames, fps: STAGE_FPS, scale: 1, audioFrames: sec.durationInFrames},
      sec.startFrame / STAGE_FPS, sec.durationInFrames / STAGE_FPS, '320k', projectRoot
    );
    console.log(`[Scene OK] 段落 "${sec.id}" (${check.actualFrames}f) 已输出并缓存 -> ${outPath}`);
    return;
  }

  const profile = ENCODING_PROFILES[mode];
  const ordered = [...SECTIONS_MANIFEST].sort((a, b) => a.startFrame - b.startFrame);
  const t0 = Date.now();
  const slicePaths = await ensureSectionsRenderedToCache(
    ordered,
    profile,
    rendersDir,
    projectRoot,
    env
  );

  const outFileMap: Record<SectionEncodeTier, string> = {
    firstcut: draft ? 'first_cut_partial_1080p60.mp4' : 'first_cut_1080p60.mp4',
    'master4k-lite': 'master_4k60_lite.mp4',
    'master4k-lossless': parseCliArg('--mode') === 'master4k-high' ? 'master_4k60_high.mp4' : 'master_4k60_lossless.mp4',
  };
  const outputLocation = path.join(rendersDir, outFileMap[mode]);
  reserveOutput(outputLocation);

  const expectedTotal = ordered.reduce((sum, sec) => sum + sec.durationInFrames, 0);
  const check = muxSlicesWithMasterAudio(
    slicePaths, rendersDir, masterWav, outputLocation,
    {frames: expectedTotal, fps: STAGE_FPS, scale: profile.scale, audioFrames: expectedTotal},
    0, undefined, '320k', projectRoot
  );

  const elapsed = Math.max(0.1, (Date.now() - t0) / 1000);
  console.log(
    `[Complete:${draft ? '试剪' : mode}] 耗时 ${formatDurationHuman(elapsed)} | 帧数=${check.actualFrames} | ${outputLocation}`
  );

  if (profile.is4K && !keepCache) afterRender(() => {
    const cleaned = cleanIntermediateArtifacts(rendersDir);
    console.log(`[Clean] 4K 定稿校验通过，已清空中间缓存 (${cleaned.join(', ') || 'clean'})。`);
  });
}

const entryArg = process.argv[1] ?? '';
if (entryArg.endsWith('render_master.ts') || entryArg.endsWith('render_master.js')) {
  main().then(finishJob).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
