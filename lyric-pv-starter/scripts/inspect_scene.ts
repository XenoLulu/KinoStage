import {reserveOutput, finishJob} from './project_job';
/**
 * 段落级 6+3 九宫格审片图 & 全曲切点四联表渲染器 (v3.2.1 · 全会话单 Server + 按段非碰撞温页复用 + 3 级自动回退 + 非 16:9 批量拼图)
 *
 * 用法：
 *   单段或多段连抽:     npm run inspect -- --scene 01-intro,02-verse
 *   全已注册段连抽:     npm run inspect -- --all
 *   全曲跨段切点表:     npm run inspect:seams (或 -- --seams --allow-partial)
 *   单会话齐出两套图:   npm run inspect -- --all --seams (或 --scene 01-intro,02-drop --seams)
 */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  RenderInternals,
  renderStill,
  selectComposition,
  type ChromiumOptions,
} from '@remotion/renderer';
import {NoReactInternals} from 'remotion/no-react';
import {SECTIONS_MANIFEST, type SectionSpec} from '../src/config/sections.manifest';
import {STAGE_HEIGHT, STAGE_WIDTH} from '../src/config/stage.constants';
import {audioEnvelopes, timelineGrid} from '../src/data/ledger.hooks';
import {SCENE_REGISTRY} from '../src/scenes/registry';
import {ensureRemotionBundle} from './bundle_cache';
import {runPreflight} from './preflight';
import {
  closeAllManagedBrowsers,
  formatBrowserCrashAdvice,
  isBrowserCrashError,
  isSandboxLaunchBlocked,
  openResilientBrowser,
  parseCliArg,
  parsePositiveInt,
  probeSystemEnvironment,
  resolveChromiumOptions,
  resolveFfmpegBinary,
  type BrowserHandle,
  type OpenedBrowserSession,
} from './runtime';

export type FrameRole = 'HOLD' | 'TRANSITION' | 'PEAK';
export type SamplePoint = {localFrame: number; role: FrameRole; note: string};

type ResolvedComposition = Awaited<ReturnType<typeof selectComposition>>;
type PreparedServer = Awaited<ReturnType<typeof RenderInternals.prepareServer>>;

interface WarmCaptureTask {
  sceneId: string;
  section: SectionSpec;
  localFrame: number;
  badge: string;
  outputPath: string;
}

interface WarmInternals {
  setPropsAndEnv: (params: Record<string, unknown>) => Promise<unknown>;
  puppeteerEvaluateWithCatch: (params: Record<string, unknown>) => Promise<unknown>;
  seekToFrame: (params: Record<string, unknown>) => Promise<void>;
  takeFrame: (params: Record<string, unknown>) => Promise<{buffer: Buffer | null}>;
  handleJavascriptException: (params: {
    page: unknown;
    onError: (err: Error) => void;
    frame: number | null;
  }) => () => Promise<void>;
}

const noopBrowserDownload = () => ({
  version: null as string | null,
  onProgress: () => undefined,
});

function clampFrame(f: number, duration: number): number {
  return Math.max(0, Math.min(Math.max(0, duration - 1), Math.round(f)));
}

function computeEvenCellDims(maxLongSide: number): {cellW: number; cellH: number} {
  const safeW = Math.max(2, STAGE_WIDTH);
  const safeH = Math.max(2, STAGE_HEIGHT);
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  if (safeW >= safeH) {
    return {
      cellW: even(maxLongSide),
      cellH: even((maxLongSide * safeH) / safeW),
    };
  }
  return {
    cellW: even((maxLongSide * safeW) / safeH),
    cellH: even(maxLongSide),
  };
}

async function runBoundedPool<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T, idx: number) => Promise<void>
) {
  const workers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({length: workers}, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx], idx);
      }
    })
  );
}

function frameAcousticEnergy(gf: number, includeBass = false): number {
  return (
    (audioEnvelopes.kick[gf] ?? 0) +
    (audioEnvelopes.snare[gf] ?? 0) +
    (audioEnvelopes.vocal[gf] ?? 0) +
    (audioEnvelopes.accompaniment[gf] ?? 0) +
    (includeBass ? (audioEnvelopes.bass[gf] ?? 0) * 0.6 : 0)
  );
}

export function selectHybridNineFrames(
  segStart: number,
  rawDuration: number
): SamplePoint[] {
  const duration = Math.max(1, rawDuration);
  const segEnd = segStart + duration;
  const minGap = Math.max(1, Math.min(6, Math.floor(duration / 18)));

  const picked: SamplePoint[] = [];
  const isTooClose = (f: number, gap = minGap) =>
    picked.some((p) => Math.abs(p.localFrame - f) < gap);

  const linesInSeg = [...timelineGrid.lines]
    .filter((ln) => ln.endFrame > segStart && ln.startFrame < segEnd)
    .sort((a, b) => a.startFrame - b.startFrame);

  const handoffs: Array<{localFrame: number; gap: number}> = [];
  for (let i = 0; i < linesInSeg.length - 1; i++) {
    const cur = linesInSeg[i];
    const nxt = linesInSeg[i + 1];
    const gap = nxt.startFrame - cur.endFrame;
    if (gap <= 15) {
      const globalMid =
        gap < 0
          ? Math.floor(
              (Math.max(segStart, nxt.startFrame) +
                Math.min(segEnd - 1, cur.endFrame)) /
                2
            )
          : nxt.startFrame + 1;
      handoffs.push({localFrame: clampFrame(globalMid - segStart, duration), gap});
    }
  }
  handoffs.sort((a, b) => a.gap - b.gap);
  for (const cand of handoffs) {
    if (picked.filter((p) => p.role === 'TRANSITION').length >= 2) break;
    if (!isTooClose(cand.localFrame)) {
      picked.push({
        localFrame: cand.localFrame,
        role: 'TRANSITION',
        note: cand.gap < 0 ? 'overlap' : 'tight-cut',
      });
    }
  }

  // 主峰值采集；若为纯器乐/无词段，增采最多 2 处分离的局部声学能量次峰，精准捕捉编曲转折
  const targetPeaks = linesInSeg.length === 0 ? 3 : 1;
  const peakSep =
    linesInSeg.length === 0
      ? Math.max(minGap, Math.floor(duration / 6))
      : minGap;
  for (let pIdx = 0; pIdx < targetPeaks; pIdx++) {
    let bestPeak = clampFrame(duration * 0.5, duration);
    let bestScore = -1;
    for (let lf = 0; lf < duration; lf++) {
      if (isTooClose(lf, pIdx === 0 ? minGap : peakSep)) continue;
      const score = frameAcousticEnergy(segStart + lf, linesInSeg.length === 0);
      if (score > bestScore) {
        bestScore = score;
        bestPeak = lf;
      }
    }
    if (bestScore > 0.05 && !isTooClose(bestPeak, pIdx === 0 ? minGap : peakSep)) {
      picked.push({
        localFrame: bestPeak,
        role: 'PEAK',
        note: pIdx === 0 ? `e=${bestScore.toFixed(2)}` : `peak#${pIdx + 1}=${bestScore.toFixed(2)}`,
      });
    } else {
      break;
    }
  }

  if (linesInSeg.length > 0) {
    const target = Math.min(linesInSeg.length, 9 - picked.length);
    for (let k = 0; k < target; k++) {
      const ln =
        linesInSeg[
          Math.min(linesInSeg.length - 1, Math.floor(((k + 0.5) / target) * linesInSeg.length))
        ];
      const visStart = Math.max(segStart, ln.startFrame);
      const visEnd = Math.min(segEnd - 1, ln.endFrame);
      const midLocal = clampFrame((visStart + visEnd) / 2 - segStart, duration);
      if (!isTooClose(midLocal)) {
        picked.push({localFrame: midLocal, role: 'HOLD', note: ln.id});
      }
    }
  }

  const anchors = Array.from({length: 27}, (_, i) =>
    clampFrame(((i + 0.5) / 27) * duration, duration)
  );
  while (picked.length < 9) {
    let farthest = 0;
    let maxDist = -1;
    for (const cand of anchors) {
      if (picked.some((p) => p.localFrame === cand)) continue;
      const dist =
        picked.length === 0
          ? duration
          : Math.min(...picked.map((p) => Math.abs(p.localFrame - cand)));
      if (dist > maxDist) {
        maxDist = dist;
        farthest = cand;
      }
    }
    if (maxDist <= 0) farthest = clampFrame(picked.length, duration);
    picked.push({localFrame: farthest, role: 'HOLD', note: 'coverage'});
  }

  return picked.slice(0, 9).sort((a, b) => a.localFrame - b.localFrame);
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgb24ToPng(rgb: Buffer, width: number, height: number): Buffer {
  const rowBytes = width * 3;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes + 1)] = 0;
    rgb.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(raw, {level: 6});
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodeBatchFramesRawRgb24(
  ffmpegBin: string,
  inputs: ReadonlyArray<string>,
  cellW: number,
  cellH: number
): Buffer | null {
  const count = inputs.length;
  if (count === 0) return Buffer.alloc(0);
  const cellBytes = cellW * cellH * 3;
  const expectedBytes = count * cellBytes;

  const args: string[] = ['-v', 'error'];
  for (const fp of inputs) args.push('-i', fp);

  if (count === 1) {
    args.push('-vf', `scale=${cellW}:${cellH}`);
  } else {
    const scaleChain = inputs
      .map((_, i) => `[${i}:v]scale=${cellW}:${cellH}[s${i}]`)
      .join(';');
    const concatInputs = inputs.map((_, i) => `[s${i}]`).join('');
    args.push(
      '-filter_complex',
      `${scaleChain};${concatInputs}concat=n=${count}:v=1:a=0[out]`,
      '-map',
      '[out]'
    );
  }

  args.push('-pix_fmt', 'rgb24', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1');

  const res = spawnSync(ffmpegBin, args, {
    maxBuffer: expectedBytes + 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status === 0 && res.stdout && res.stdout.length >= expectedBytes) {
    return res.stdout;
  }
  return null;
}

/**
 * 零外部依赖拼图：优先单次 FFmpeg filter_complex concat 批量缩放解码整表全部帧（失败自动回退逐帧解码），
 * 内存拼接并由 Node 原生 zlib 直接编码标准无损 PNG（支持绘制切点亮白中线）
 */
function stitchGridWithFfmpeg(
  framePaths: string[],
  cols: number,
  rows: number,
  cellW: number,
  cellH: number,
  outputPath: string,
  highlightDividerAfterCol?: number
) {
  const ffmpegBin = resolveFfmpegBinary();
  const gap = 2;
  const outW = gap + cols * (cellW + gap);
  const outH = gap + rows * (cellH + gap);
  const canvas = Buffer.alloc(outW * outH * 3, 10);

  const count = Math.min(framePaths.length, cols * rows);
  const slicePaths = framePaths.slice(0, count);
  const cellBytes = cellW * cellH * 3;
  const rowStride = cellW * 3;

  const blitFrame = (idx: number, frameRgb: Buffer, frameOffset: number) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const dstX = gap + col * (cellW + gap);
    const dstY = gap + row * (cellH + gap);
    for (let y = 0; y < cellH; y++) {
      const srcOff = frameOffset + y * rowStride;
      const dstOff = ((dstY + y) * outW + dstX) * 3;
      frameRgb.copy(canvas, dstOff, srcOff, srcOff + rowStride);
    }
  };

  const batchBuf = decodeBatchFramesRawRgb24(ffmpegBin, slicePaths, cellW, cellH);
  if (batchBuf) {
    for (let idx = 0; idx < count; idx++) {
      blitFrame(idx, batchBuf, idx * cellBytes);
    }
  } else {
    for (let idx = 0; idx < count; idx++) {
      const res = spawnSync(
        ffmpegBin,
        [
          '-v', 'error',
          '-i', slicePaths[idx],
          '-vf', `scale=${cellW}:${cellH}`,
          '-pix_fmt', 'rgb24',
          '-c:v', 'rawvideo',
          '-f', 'image2pipe',
          'pipe:1',
        ],
        {maxBuffer: cellBytes + 1024 * 1024, windowsHide: true}
      );
      if (res.status !== 0 || !res.stdout || res.stdout.length < cellBytes) {
        throw new Error(`[Tile Error] 解码单帧失败: ${slicePaths[idx]}`);
      }
      blitFrame(idx, res.stdout, 0);
    }
  }

  if (
    highlightDividerAfterCol !== undefined &&
    highlightDividerAfterCol >= 0 &&
    highlightDividerAfterCol < cols - 1
  ) {
    const divX = gap + (highlightDividerAfterCol + 1) * (cellW + gap) - gap;
    for (let y = 0; y < outH; y++) {
      for (let dx = 0; dx < gap; dx++) {
        const off = (y * outW + (divX + dx)) * 3;
        canvas[off] = 235;
        canvas[off + 1] = 235;
        canvas[off + 2] = 235;
      }
    }
  }

  fs.writeFileSync(outputPath, encodeRgb24ToPng(canvas, outW, outH));
}

function cleanPngsInDir(dir: string) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    if (ent.isFile() && ent.name.endsWith('.png')) {
      fs.rmSync(path.join(dir, ent.name), {force: true});
    }
  }
}

function makeBaseSceneInputProps(section: SectionSpec): Record<string, unknown> {
  return {
    sceneId: section.id,
    sectionStartFrame: section.startFrame,
    sectionDurationInFrames: section.durationInFrames,
    withMasterAudio: false,
  };
}

function tryLoadWarmInternals(): WarmInternals | null {
  try {
    const req = createRequire(import.meta.url);
    const distDir = path.dirname(req.resolve('@remotion/renderer'));
    const setPropsAndEnv = req(path.join(distDir, 'set-props-and-env.js')).setPropsAndEnv;
    const puppeteerEvaluateWithCatch = req(
      path.join(distDir, 'puppeteer-evaluate.js')
    ).puppeteerEvaluateWithCatch;
    const seekToFrame = req(path.join(distDir, 'seek-to-frame.js')).seekToFrame;
    const takeFrame = req(path.join(distDir, 'take-frame.js')).takeFrame;
    const handleJavascriptException = req(
      path.join(distDir, 'error-handling', 'handle-javascript-exception.js')
    ).handleJavascriptException;
    if (
      typeof setPropsAndEnv === 'function' &&
      typeof puppeteerEvaluateWithCatch === 'function' &&
      typeof seekToFrame === 'function' &&
      typeof takeFrame === 'function' &&
      typeof handleJavascriptException === 'function'
    ) {
      return {
        setPropsAndEnv,
        puppeteerEvaluateWithCatch,
        seekToFrame,
        takeFrame,
        handleJavascriptException,
      };
    }
  } catch {
    // 未来 Remotion 升版变更内部路径时交上层自动降级 Tier 2 / Tier 3
  }
  return null;
}

/**
 * 拆分为「同批内 localFrame 互不碰撞」的批次：
 * @remotion/bundler/renderEntry.tsx:110 的 if (!video) 守卫禁止同页二次调用 remotion_setBundleMode，
 * 因此常规段 1 批仅开 1 温页；仅当极短段九宫格与切点撞同一 localFrame 时自动拆第 2 批同 Server 温页。
 */
export function partitionNonCollidingBatches(
  tasks: ReadonlyArray<WarmCaptureTask>
): WarmCaptureTask[][] {
  const batches: WarmCaptureTask[][] = [];
  for (const task of tasks) {
    let placed = false;
    for (const batch of batches) {
      if (!batch.some((t) => t.localFrame === task.localFrame)) {
        batch.push(task);
        placed = true;
        break;
      }
    }
    if (!placed) batches.push([task]);
  }
  for (const batch of batches) {
    batch.sort((a, b) => a.localFrame - b.localFrame);
  }
  return batches;
}

async function selectSceneComposition(params: {
  section: SectionSpec;
  bundleLocation: string;
  server: PreparedServer | null;
  session: OpenedBrowserSession;
  chromiumOptions: ChromiumOptions;
  timeoutInMilliseconds: number;
  compCache: Map<string, ResolvedComposition>;
}): Promise<ResolvedComposition> {
  const {
    section,
    bundleLocation,
    server,
    session,
    chromiumOptions,
    timeoutInMilliseconds,
    compCache,
  } = params;
  const cached = compCache.get(section.id);
  if (cached) return cached;

  const baseProps = makeBaseSceneInputProps(section);
  let comp: ResolvedComposition;

  if (server && typeof RenderInternals?.internalSelectComposition === 'function') {
    const serialized = NoReactInternals.serializeJSONWithDate({
      data: baseProps,
      indent: undefined,
      staticBase: null,
    }).serializedString;
    const res = await RenderInternals.internalSelectComposition({
      id: `Scene-${section.id}`,
      serveUrl: server.serveUrl,
      server,
      puppeteerInstance: session.browser,
      browserExecutable: session.browserExecutable,
      chromiumOptions,
      envVariables: {},
      serializedInputPropsWithCustomSchema: serialized,
      onBrowserLog: null,
      port: null,
      timeoutInMilliseconds,
      logLevel: 'info',
      indent: false,
      offthreadVideoCacheSizeInBytes: null,
      binariesDirectory: null,
      onBrowserDownload: noopBrowserDownload,
      onServeUrlVisited: () => undefined,
    });
    comp = res.metadata;
  } else {
    comp = await selectComposition({
      serveUrl: bundleLocation,
      id: `Scene-${section.id}`,
      inputProps: baseProps,
      puppeteerInstance: session.browser,
      browserExecutable: session.browserExecutable ?? undefined,
      chromiumOptions,
      timeoutInMilliseconds,
    });
  }

  compCache.set(section.id, comp);
  return comp;
}

async function captureSceneBatchOnWarmPage(params: {
  warm: WarmInternals;
  server: PreparedServer;
  browser: BrowserHandle;
  composition: ResolvedComposition;
  baseProps: Record<string, unknown>;
  batch: ReadonlyArray<WarmCaptureTask>;
  scale: number;
  timeoutInMilliseconds: number;
}) {
  const {
    warm,
    server,
    browser,
    composition,
    baseProps,
    batch,
    scale,
    timeoutInMilliseconds,
  } = params;
  if (batch.length === 0) return;

  const qaBadges: Record<number, string> = {};
  for (const t of batch) qaBadges[t.localFrame] = t.badge;

  const serializedInput = NoReactInternals.serializeJSONWithDate({
    data: {...baseProps, __qaBadges: qaBadges},
    indent: undefined,
    staticBase: null,
  }).serializedString;
  const serializedResolved = NoReactInternals.serializeJSONWithDate({
    data: {...composition.props, __qaBadges: qaBadges},
    indent: undefined,
    staticBase: null,
  }).serializedString;

  const page = await browser.newPage(server.sourceMap, 'info', false);
  let rejectFatal!: (err: Error) => void;
  const fatalPromise = new Promise<never>((_, rej) => {
    rejectFatal = rej;
  });

  let currentFrame: number | null = batch[0].localFrame;
  const onFatal = (err: Error) => {
    const msg = err?.message ?? String(err);
    const wrapped =
      currentFrame !== null && !msg.includes(`frame ${currentFrame}`)
        ? Object.assign(err instanceof Error ? err : new Error(msg), {
            message: `[${composition.id} @ frame ${currentFrame}] ${msg}`,
          })
        : err instanceof Error
        ? err
        : new Error(msg);
    rejectFatal(wrapped);
  };

  const cleanJs = warm.handleJavascriptException({page, onError: onFatal, frame: null});
  page.on('error', onFatal);

  try {
    await Promise.race([
      fatalPromise,
      (async () => {
        await page.setViewport({
          width: composition.width,
          height: composition.height,
          deviceScaleFactor: scale,
        });
        await warm.setPropsAndEnv({
          serializedInputPropsWithCustomSchema: serializedInput,
          envVariables: {},
          page,
          serveUrl: server.serveUrl,
          initialFrame: batch[0].localFrame,
          timeoutInMilliseconds,
          proxyPort: server.offthreadPort,
          retriesRemaining: 2,
          audioEnabled: false,
          videoEnabled: true,
          indent: false,
          logLevel: 'info',
          onServeUrlVisited: () => undefined,
        });
        await warm.puppeteerEvaluateWithCatch({
          pageFunction: (
            id: string,
            props: string,
            durationInFrames: number,
            fps: number,
            height: number,
            width: number,
            defaultCodec: string | null
          ) => {
            (
              window as unknown as {remotion_setBundleMode: (cfg: unknown) => void}
            ).remotion_setBundleMode({
              type: 'composition',
              compositionName: id,
              serializedResolvedPropsWithSchema: props,
              compositionDurationInFrames: durationInFrames,
              compositionFps: fps,
              compositionHeight: height,
              compositionWidth: width,
              compositionDefaultCodec: defaultCodec,
            });
          },
          args: [
            composition.id,
            serializedResolved,
            composition.durationInFrames,
            composition.fps,
            composition.height,
            composition.width,
            composition.defaultCodec,
          ],
          frame: null,
          page,
          timeoutInMilliseconds,
        });

        for (const task of batch) {
          currentFrame = task.localFrame;
          await warm.seekToFrame({
            frame: task.localFrame,
            composition: composition.id,
            page,
            timeoutInMilliseconds,
            logLevel: 'info',
            indent: false,
            attempt: 0,
          });
          await warm.takeFrame({
            freePage: page,
            imageFormat: 'png',
            jpegQuality: undefined,
            frame: task.localFrame,
            width: composition.width,
            height: composition.height,
            output: task.outputPath,
            scale,
            wantsBuffer: false,
            timeoutInMilliseconds,
          });
        }
      })(),
    ]);
  } finally {
    await cleanJs().catch(() => undefined);
    page.off('error', onFatal);
    await page.close().catch(() => undefined);
  }
}

async function captureTaskFallbackStill(params: {
  task: WarmCaptureTask;
  composition: ResolvedComposition;
  bundleLocation: string;
  server: PreparedServer | null;
  session: OpenedBrowserSession;
  chromiumOptions: ChromiumOptions;
  scale: number;
  timeoutInMilliseconds: number;
}) {
  const {
    task,
    composition,
    bundleLocation,
    server,
    session,
    chromiumOptions,
    scale,
    timeoutInMilliseconds,
  } = params;
  const inputProps = {
    ...makeBaseSceneInputProps(task.section),
    __qaBadge: task.badge,
    __qaBadges: {[task.localFrame]: task.badge},
  };
  const resolvedProps = {
    ...composition.props,
    __qaBadge: task.badge,
    __qaBadges: {[task.localFrame]: task.badge},
  };

  if (server && typeof RenderInternals?.internalRenderStill === 'function') {
    await RenderInternals.internalRenderStill({
      composition: {...composition, props: resolvedProps},
      serveUrl: server.serveUrl,
      server,
      output: task.outputPath,
      frame: task.localFrame,
      scale,
      imageFormat: 'png',
      jpegQuality: RenderInternals.DEFAULT_JPEG_QUALITY ?? 80,
      overwrite: true,
      puppeteerInstance: session.browser,
      browserExecutable: session.browserExecutable,
      chromiumOptions,
      envVariables: {},
      onBrowserLog: null,
      onDownload: null,
      cancelSignal: null,
      port: null,
      indent: false,
      logLevel: 'info',
      timeoutInMilliseconds,
      offthreadVideoCacheSizeInBytes: null,
      binariesDirectory: null,
      onBrowserDownload: noopBrowserDownload,
      onArtifact: null,
      serializedInputPropsWithCustomSchema: NoReactInternals.serializeJSONWithDate({
        data: inputProps,
        indent: undefined,
        staticBase: null,
      }).serializedString,
      serializedResolvedPropsWithCustomSchema: NoReactInternals.serializeJSONWithDate({
        data: resolvedProps,
        indent: undefined,
        staticBase: null,
      }).serializedString,
    });
    return;
  }

  await renderStill({
    composition: {...composition, props: resolvedProps},
    serveUrl: bundleLocation,
    output: task.outputPath,
    frame: task.localFrame,
    scale,
    imageFormat: 'png',
    inputProps,
    puppeteerInstance: session.browser,
    browserExecutable: session.browserExecutable ?? undefined,
    chromiumOptions,
    timeoutInMilliseconds,
  });
}

interface PlannedSceneSheet {
  section: SectionSpec;
  framePaths: string[];
  sheetOut: string;
}

interface PlannedSeamsSheet {
  pairCount: number;
  framePaths: string[];
  sheetOut: string;
}

function buildCapturePlan(options: {
  sceneIds: string[];
  wantSeams: boolean;
  allowPartial: boolean;
}) {
  const {sceneIds, wantSeams, allowPartial} = options;
  const allTasks: WarmCaptureTask[] = [];
  const sceneSheets: PlannedSceneSheet[] = [];
  let seamsSheet: PlannedSeamsSheet | null = null;

  for (const sceneId of sceneIds) {
    const section = SECTIONS_MANIFEST.find((s) => s.id === sceneId);
    if (!section) throw new Error(`在 sections.manifest.ts 未找到段落: ${sceneId}`);

    const samples = selectHybridNineFrames(section.startFrame, section.durationInFrames);
    console.log(`[Inspect] 段落 ${sceneId} | 6+3 抽帧计划:`);
    samples.forEach((s, idx) => {
      console.log(
        `  #${idx + 1} [${s.role}] local=${s.localFrame} global=${section.startFrame + s.localFrame} (${s.note})`
      );
    });

    const outDir = path.resolve(process.cwd(), '_work', 'qa_sheets', sceneId);
    fs.mkdirSync(outDir, {recursive: true});
    reserveOutput(outDir + '_sheet.png');
    cleanPngsInDir(outDir);

    const framePaths: string[] = [];
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const globalF = section.startFrame + s.localFrame;
      const outFrame = path.join(outDir, `frame_${i + 1}.png`);
      framePaths.push(outFrame);
      allTasks.push({
        sceneId: section.id,
        section,
        localFrame: s.localFrame,
        badge: `#${i + 1} ${s.role} | f:${globalF}`,
        outputPath: outFrame,
      });
    }

    sceneSheets.push({
      section,
      framePaths,
      sheetOut: path.resolve(process.cwd(), '_work', 'qa_sheets', `${sceneId}_sheet.png`),
    });
  }

  if (wantSeams) {
    const ordered = [...SECTIONS_MANIFEST].sort((a, b) => a.startFrame - b.startFrame);
    const pairs: Array<{prev: SectionSpec; next: SectionSpec}> = [];
    for (let i = 0; i < ordered.length - 1; i++) {
      const prev = ordered[i];
      const next = ordered[i + 1];
      if (allowPartial && (!SCENE_REGISTRY[prev.id] || !SCENE_REGISTRY[next.id])) continue;
      pairs.push({prev, next});
    }

    if (pairs.length === 0) {
      console.log('[Inspect Seams] 暂无可抽检的相邻已注册段落对。');
    } else {
      const outDir = path.resolve(process.cwd(), '_work', 'qa_sheets', '_seams');
      fs.mkdirSync(outDir, {recursive: true});
      reserveOutput(outDir + '_sheet.png');
      cleanPngsInDir(outDir);

      const seamFramePaths: string[] = [];
      let seqIdx = 1;
      for (let pIdx = 0; pIdx < pairs.length; pIdx++) {
        const {prev, next} = pairs[pIdx];
        const prevDur = Math.max(1, prev.durationInFrames);
        const nextDur = Math.max(1, next.durationInFrames);
        const probes = [
          {sec: prev, localFrame: clampFrame(prevDur - 2, prevDur), tag: `${prev.id} [-2f]`},
          {sec: prev, localFrame: clampFrame(prevDur - 1, prevDur), tag: `${prev.id} [-1f]`},
          {sec: next, localFrame: 0, tag: `CUT -> ${next.id} [0f]`},
          {sec: next, localFrame: clampFrame(1, nextDur), tag: `${next.id} [+1f]`},
        ];
        console.log(
          `[Inspect Seams] #${pIdx + 1} ${prev.id} -> ${next.id} @ cut=${next.startFrame}`
        );

        for (const pr of probes) {
          const globalF = pr.sec.startFrame + pr.localFrame;
          const outFrame = path.join(outDir, `seam_${String(seqIdx++).padStart(3, '0')}.png`);
          seamFramePaths.push(outFrame);
          allTasks.push({
            sceneId: pr.sec.id,
            section: pr.sec,
            localFrame: pr.localFrame,
            badge: `#${pIdx + 1} ${pr.tag} | f:${globalF}`,
            outputPath: outFrame,
          });
        }
      }

      seamsSheet = {
        pairCount: pairs.length,
        framePaths: seamFramePaths,
        sheetOut: path.resolve(process.cwd(), '_work', 'qa_sheets', '_seams_sheet.png'),
      };
    }
  }

  return {allTasks, sceneSheets, seamsSheet};
}

async function executeCapturePass(params: {
  allTasks: ReadonlyArray<WarmCaptureTask>;
  bundleLocation: string;
  chromiumOptions: ChromiumOptions;
  warmPageConcurrency: number;
  scale: number;
}) {
  const {allTasks, bundleLocation, chromiumOptions, warmPageConcurrency, scale} = params;
  if (allTasks.length === 0) return;

  const timeoutInMilliseconds = RenderInternals?.DEFAULT_TIMEOUT ?? 30_000;
  const warm = tryLoadWarmInternals();
  const canPrepareServer = typeof RenderInternals?.prepareServer === 'function';

  const session = await openResilientBrowser({
    chromiumOptions,
    forceDeviceScaleFactor: scale,
  });

  let server: PreparedServer | null = null;
  try {
    if (canPrepareServer) {
      server = await RenderInternals.prepareServer({
        webpackConfigOrServeUrl: bundleLocation,
        port: null,
        remotionRoot:
          typeof RenderInternals.findRemotionRoot === 'function'
            ? RenderInternals.findRemotionRoot()
            : process.cwd(),
        concurrency: warmPageConcurrency,
        logLevel: 'info',
        indent: false,
        offthreadVideoCacheSizeInBytes: null,
        binariesDirectory: null,
        forceIPv4: false,
      });
    }

    // 按 sceneId 聚合任务，保证九宫格与切点共享同一段温页
    const byScene = new Map<string, WarmCaptureTask[]>();
    for (const task of allTasks) {
      const list = byScene.get(task.sceneId);
      if (list) list.push(task);
      else byScene.set(task.sceneId, [task]);
    }

    const compCache = new Map<string, ResolvedComposition>();
    for (const [, tasks] of byScene) {
      await selectSceneComposition({
        section: tasks[0].section,
        bundleLocation,
        server,
        session,
        chromiumOptions,
        timeoutInMilliseconds,
        compCache,
      });
    }

    if (server && warm) {
      const batchJobs: Array<{
        section: SectionSpec;
        composition: ResolvedComposition;
        batch: WarmCaptureTask[];
      }> = [];
      for (const [sceneId, tasks] of byScene) {
        const comp = compCache.get(sceneId)!;
        const batches = partitionNonCollidingBatches(tasks);
        for (const batch of batches) {
          batchJobs.push({section: tasks[0].section, composition: comp, batch});
        }
      }

      console.log(
        `[Inspect Engine] Tier-1 单 Server + 按段温页复用 | 总帧=${allTasks.length} | 温页数=${batchJobs.length} | 并发=${warmPageConcurrency}`
      );
      await runBoundedPool(batchJobs, warmPageConcurrency, async (job) => {
        await captureSceneBatchOnWarmPage({
          warm,
          server: server!,
          browser: session.browser,
          composition: job.composition,
          baseProps: makeBaseSceneInputProps(job.section),
          batch: job.batch,
          scale,
          timeoutInMilliseconds,
        });
      });
    } else {
      const tierLabel = server
        ? 'Tier-2 单 Server + internalRenderStill 回退'
        : 'Tier-3 公开 renderStill 回退';
      console.warn(
        `[Inspect Engine] 内部温页接口不可用，已自动切换至 ${tierLabel} (总帧=${allTasks.length})`
      );
      await runBoundedPool(allTasks, warmPageConcurrency, async (task) => {
        const comp = compCache.get(task.sceneId)!;
        await captureTaskFallbackStill({
          task,
          composition: comp,
          bundleLocation,
          server,
          session,
          chromiumOptions,
          scale,
          timeoutInMilliseconds,
        });
      });
    }
  } finally {
    if (server) {
      await server.compositor
        ?.executeCommand('CloseAllVideos', {})
        .catch(() => undefined);
      await server.closeServer(false).catch(() => undefined);
    }
    await session.browser.close(true, 'info', false).catch(() => undefined);
    await closeAllManagedBrowsers();
  }
}

async function runInspectSession(options: {
  sceneIds: string[];
  wantSeams: boolean;
  allowPartial: boolean;
}) {
  const {sceneIds, wantSeams, allowPartial} = options;

  if (wantSeams) {
    const pre = runPreflight({
      stage: allowPartial ? 'graybox' : 'full',
      allowPartial,
      logReport: true,
    });
    if (pre.errors.length > 0) {
      console.error('[Blocked] Preflight 未通过，无法生成切点检视表。');
      process.exit(1);
    }
  }

  if (sceneIds.length > 0 && (!wantSeams || allowPartial)) {
    for (const id of sceneIds) {
      const pre = runPreflight({stage: 'scene', targetSceneId: id, logReport: true});
      if (pre.errors.length > 0) {
        console.error(`[Blocked] 段落 "${id}" Preflight 未通过。`);
        process.exit(1);
      }
    }
  }

  const env = probeSystemEnvironment(process.cwd());
  const explicitConc = parsePositiveInt(parseCliArg('--concurrency'));
  const defaultWarmConc = env.availMemGB >= 10 && env.cpuThreads >= 4 ? 2 : 1;
  const warmPageConcurrency = explicitConc
    ? Math.max(1, Math.min(4, explicitConc))
    : defaultWarmConc;

  const {allTasks, sceneSheets, seamsSheet} = buildCapturePlan(options);
  if (allTasks.length === 0) return;

  const bundleLocation = await ensureRemotionBundle(process.cwd());
  const baseChromiumOpts = resolveChromiumOptions();
  const scale = 0.5;

  try {
    await executeCapturePass({
      allTasks,
      bundleLocation,
      chromiumOptions: baseChromiumOpts,
      warmPageConcurrency,
      scale,
    });
  } catch (err) {
    if (isSandboxLaunchBlocked(err)) {
      console.error(formatBrowserCrashAdvice(err));
      throw err;
    }
    if (isBrowserCrashError(err) && baseChromiumOpts.gl !== 'swangle') {
      console.warn(
        `[Inspect Self-Heal] 捕获渲染期浏览器崩溃，已销毁旧实例，切换 gl=swangle + 单温页重试一次...`
      );
      await closeAllManagedBrowsers();
      await executeCapturePass({
        allTasks,
        bundleLocation,
        chromiumOptions: {...baseChromiumOpts, gl: 'swangle'},
        warmPageConcurrency: 1,
        scale,
      });
    } else {
      throw err;
    }
  }

  const sheetDims = computeEvenCellDims(640);
  for (const s of sceneSheets) {
    stitchGridWithFfmpeg(s.framePaths, 3, 3, sheetDims.cellW, sheetDims.cellH, s.sheetOut);
    console.log(
      `[Contact Sheet] 3×3 九宫格已生成 (${sheetDims.cellW}×${sheetDims.cellH}/格) -> ${s.sheetOut}`
    );
  }

  if (seamsSheet) {
    const seamDims = computeEvenCellDims(480);
    stitchGridWithFfmpeg(
      seamsSheet.framePaths,
      4,
      seamsSheet.pairCount,
      seamDims.cellW,
      seamDims.cellH,
      seamsSheet.sheetOut,
      1
    );
    console.log(
      `[Seams Sheet] ${seamsSheet.pairCount} 处切点四联表已生成 (${seamDims.cellW}×${seamDims.cellH}/格) -> ${seamsSheet.sheetOut}`
    );
  }
}

async function main() {
  const wantSeams = process.argv.includes('--seams');
  const allowPartial = process.argv.includes('--allow-partial');
  const isAll = process.argv.includes('--all');
  const rawScene = parseCliArg('--scene');
  const targetIds = isAll
    ? SECTIONS_MANIFEST.filter((s) => Boolean(SCENE_REGISTRY[s.id])).map((s) => s.id)
    : rawScene
    ? rawScene
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  if (targetIds.length === 0 && !wantSeams) {
    console.error(
      '用法:\n  npm run inspect -- --scene <id1[,id2,...]> [--seams]\n  npm run inspect -- --all [--seams]\n  npm run inspect:seams [-- --allow-partial]'
    );
    process.exit(1);
  }

  await runInspectSession({
    sceneIds: targetIds,
    wantSeams,
    allowPartial,
  });
}

const entryArg = process.argv[1] ?? '';
if (entryArg.endsWith('inspect_scene.ts') || entryArg.endsWith('inspect_scene.js')) {
  main().then(finishJob).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
