/**
 * 双硬门禁 + 双一键豁免静态检查器：校验时间轴连续性、拍网数学不变量、跨句切点、真字形 cmap 覆盖度、目标注册表与 Remotion 版本一致性 (v3.2.2)
 *
 * 用法：
 *   npm run preflight -- [--stage graybox|scene|draft|full] [--scene <id>] [--allow-partial]
 */
import './project_job';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {SECTIONS_MANIFEST} from '../src/config/sections.manifest';
import {THEME_TOKENS} from '../src/config/theme.tokens';
import {
  audioEnvelopes,
  timelineGrid,
  type AudioEnvelopesData,
  type BeatPoint,
  type LyricLineItem,
  type TimelineGridData,
} from '../src/data/ledger.hooks';
import {SCENE_REGISTRY} from '../src/scenes/registry';
import {fileSha256, parseCliArg} from './env_probe.mjs';
import {
  checkTextCoverage,
  inspectFontBinary,
  type FontBinaryInspection,
} from './font_cmap.mjs';

export type PreflightStage = 'graybox' | 'scene' | 'draft' | 'full';

export interface PreflightOptions {
  projectRoot?: string;
  stage?: PreflightStage;
  targetSceneId?: string;
  allowPartial?: boolean;
  logReport?: boolean;
}

export interface PreflightResult {
  stage: PreflightStage;
  errors: string[];
  warnings: string[];
}

export interface FontAuditResult {
  errors: string[];
  warnings: string[];
}

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const PLACEHOLDER_LYRIC_MARKERS = ['第一句示例歌词', '在此粘贴纯文本歌词'];

function isRealLyricLine(ln: LyricLineItem): boolean {
  const txt = (ln.text ?? '').trim();
  if (!txt) return false;
  return !PLACEHOLDER_LYRIC_MARKERS.some((marker) => txt.includes(marker));
}

export function auditRemotionDependencies(projectRoot = process.cwd()): string[] {
  const errors: string[] = [];
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return ['[依赖门禁] 未找到 package.json。'];
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {})};
    let canonicalVer: string | null = null;
    let canonicalPkg = '';

    for (const [name, ver] of Object.entries(allDeps)) {
      if (name !== 'remotion' && !name.startsWith('@remotion/')) continue;
      if (!EXACT_SEMVER_RE.test(ver)) {
        errors.push(
          `[依赖门禁] "${name}": "${ver}" 须锁定为精确三段版本号（无 ^ / ~）。`
        );
        continue;
      }
      const installed = path.join(projectRoot, 'node_modules', name, 'package.json');
      if (!fs.existsSync(installed) || JSON.parse(fs.readFileSync(installed, 'utf8')).version !== ver)
        errors.push(`[依赖门禁] ${name} 实装版本与 ${ver} 不符，请重新挂载匹配的依赖。`);
      if (canonicalVer === null) {
        canonicalVer = ver;
        canonicalPkg = name;
      } else if (ver !== canonicalVer) {
        errors.push(
          `[依赖门禁] "${name}" (${ver}) 与 "${canonicalPkg}" (${canonicalVer}) 版本不一致。`
        );
      }
    }
  } catch (err) {
    errors.push(
      `[依赖门禁] 解析 package.json 失败: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return errors;
}

/**
 * 3B 字体真字形门禁：
 * 1. 二进制硬阻断（error）：文件缺失、<1024B、HTML 错页、非法魔数、0 字形；
 * 2. 真歌词覆盖度硬阻断（error）+ 显式一键豁免：当已登记字体全部可解析且存在真实歌词时，
 *    并集缺字默认报 error（置 THEME_TOKENS.allowCustomGlyphs = true 或含 .woff2 不可静态解析字体时降级 warning）。
 */
export function auditFontAssets(
  projectRoot = process.cwd(),
  options?: {
    lines?: ReadonlyArray<LyricLineItem>;
    allowCustomGlyphs?: boolean;
  }
): FontAuditResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fontsDir = path.resolve(projectRoot, 'public', 'assets', 'fonts');
  const parseableFonts: FontBinaryInspection[] = [];
  const unparseableFiles: string[] = [];

  for (const item of THEME_TOKENS.fontAssets) {
    if (!item.file || !item.file.trim()) {
      errors.push(`[字体门禁] fontAssets 中 "${item.family}" 的 file 字段为空。`);
      continue;
    }
    const fullPath = path.join(fontsDir, item.file);
    if (!fs.existsSync(fullPath)) {
      errors.push(
        `[字体门禁] 已登记字体不存在: public/assets/fonts/${item.file} (family="${item.family}")。`
      );
      continue;
    }
    const inspection = inspectFontBinary(fullPath);
    if (!inspection.ok) {
      errors.push(
        `[字体门禁] public/assets/fonts/${item.file} (family="${item.family}"): ${inspection.error ?? '二进制校验失败'}。`
      );
      continue;
    }
    if (inspection.parseable) {
      parseableFonts.push(inspection);
    } else {
      unparseableFiles.push(item.file);
    }
  }

  const linesToCheck = (options?.lines ?? timelineGrid.lines).filter(isRealLyricLine);
  const allowCustomGlyphs =
    options?.allowCustomGlyphs ??
    (THEME_TOKENS as {allowCustomGlyphs?: boolean}).allowCustomGlyphs === true;

  if (THEME_TOKENS.fontAssets.length > 0 && linesToCheck.length > 0) {
    if (parseableFonts.length > 0) {
      const cov = checkTextCoverage(parseableFonts, linesToCheck);
      if (cov.missing.length > 0) {
        const preview = cov.missing
          .slice(0, 20)
          .map((m) => {
            const loc = m.lineIds.length > 0 ? `@${m.lineIds.slice(0, 2).join(',')}` : '';
            return `${m.char}(${m.hex}${loc})`;
          })
          .join(' ');
        const tail = cov.missing.length > 20 ? ` 等共 ${cov.missing.length} 字` : '';

        if (!allowCustomGlyphs && unparseableFiles.length === 0) {
          errors.push(
            `[字体缺字门禁] 已登记字库并集未覆盖真实歌词字符 (${cov.missing.length}/${cov.checkedUniqueChars}): ${preview}${tail}。请更换全字集开源字体；若本曲刻意采用定制 PNG/SVG 艺术字标或仅登记西文 HUD 字体，可在 src/config/theme.tokens.ts 显式设置 allowCustomGlyphs: true 豁免。`
          );
        } else {
          const reason = allowCustomGlyphs
            ? '已开启 THEME_TOKENS.allowCustomGlyphs=true 豁免'
            : `含不可静态解析的 WOFF2 字体 (${unparseableFiles.join(', ')})，无法排除其已覆盖缺字`;
          warnings.push(
            `[字体缺字提示] 可解析字库并集未覆盖 ${cov.missing.length}/${cov.checkedUniqueChars} 个歌词字符 (${reason}): ${preview}${tail}。`
          );
        }
      }
    } else if (unparseableFiles.length > 0) {
      warnings.push(
        `[字体提示] 仅登记了 WOFF 2.0 字体 (${unparseableFiles.join(', ')})，已通过二进制魔数校验，静态门禁不解码 Brotli cmap，请通过 inspect 抽帧核验字形。`
      );
    }
  }

  return {errors, warnings};
}

export function detectMidLineCuts(
  sortedSections: ReadonlyArray<{
    id: string;
    startFrame: number;
    durationInFrames: number;
    allowVocalOverlap?: boolean;
  }>,
  lines: ReadonlyArray<LyricLineItem>,
  totalFrames: number
): string[] {
  const cutIssues: string[] = [];
  if (sortedSections.length <= 1 || lines.length === 0) return cutIssues;

  const orderedLines = [...lines].sort((a, b) => a.startFrame - b.startFrame);
  for (let sIdx = 1; sIdx < sortedSections.length; sIdx++) {
    const sec = sortedSections[sIdx];
    if (sec.allowVocalOverlap) continue;
    const cut = sec.startFrame;

    for (let lIdx = 0; lIdx < orderedLines.length; lIdx++) {
      const ln = orderedLines[lIdx];
      if (ln.startFrame < cut && ln.endFrame > cut) {
        const prevEnd = lIdx > 0 ? orderedLines[lIdx - 1].endFrame : 0;
        const nextStart =
          lIdx + 1 < orderedLines.length
            ? orderedLines[lIdx + 1].startFrame
            : totalFrames;
        const safeBefore =
          prevEnd <= ln.startFrame
            ? Math.floor((prevEnd + ln.startFrame) / 2)
            : ln.startFrame;
        const safeAfter =
          ln.endFrame <= nextStart
            ? Math.floor((ln.endFrame + nextStart) / 2)
            : ln.endFrame;
        cutIssues.push(
          `[跨句切点] 段落 "${sec.id}" 切点 frame=${cut} 切穿 ${ln.id} [${ln.startFrame}, ${ln.endFrame})「${ln.text}」；建议移至气口 frame=${safeBefore} 或 ${safeAfter}（刻意 L-Cut 可置 allowVocalOverlap: true）。`
        );
      }
    }
  }
  return cutIssues;
}

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

const VALID_BEAT_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32]);

function isValidTimeSignatureTuple(sig: unknown): sig is [number, number] {
  return (
    Array.isArray(sig) &&
    sig.length === 2 &&
    Number.isInteger(sig[0]) &&
    sig[0] >= 1 &&
    Number.isInteger(sig[1]) &&
    VALID_BEAT_DENOMINATORS.has(sig[1])
  );
}

export function validateBeatGridInvariants(
  beats: ReadonlyArray<BeatPoint>,
  timeSignature: unknown,
  bpm: unknown,
  totalFrames: number,
  allowEndFrameBeat = true
): string[] {
  const errors: string[] = [];

  if (typeof bpm !== 'number' || !Number.isFinite(bpm) || bpm <= 0) {
    errors.push(`[账本拍网] bpm (${String(bpm)}) 非法，须为有限正数。`);
  }

  if (!isValidTimeSignatureTuple(timeSignature)) {
    errors.push(
      `[账本拍网] timeSignature (${JSON.stringify(timeSignature)}) 非法，分子须为 >= 1 的整数，分母须属于 {1, 2, 4, 8, 16, 32}。`
    );
  }

  if (!Array.isArray(beats) || beats.length === 0) {
    errors.push('[账本拍网] beats 拍网数组不能为空。');
    return errors;
  }

  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    errors.push(
      `[账本拍网] totalFrames (${String(totalFrames)}) 非法，须为正整数。`
    );
    return errors;
  }

  const maxAllowedFrame = allowEndFrameBeat
    ? totalFrames
    : Math.max(0, totalFrames - 1);

  let barExplicitBeatsInBar: number | undefined;
  let barExplicitTimeSig: [number, number] | undefined;

  for (let i = 0; i < beats.length; i++) {
    if (errors.length >= 32) {
      errors.push('[账本拍网] 拍网错误过多，已省略后续报错。');
      break;
    }

    const b = beats[i];
    if (!b || typeof b !== 'object') {
      errors.push(`[账本拍网] beats[${i}] 不是有效拍点对象。`);
      continue;
    }

    if (!Number.isInteger(b.frame) || b.frame < 0 || b.frame > maxAllowedFrame) {
      errors.push(
        `[账本拍网] beats[${i}] frame=${String(b.frame)} 越界，须为 [0, ${maxAllowedFrame}] 内的整数。`
      );
    }

    if (i > 0) {
      const prev = beats[i - 1];
      if (
        prev &&
        Number.isInteger(b.frame) &&
        Number.isInteger(prev.frame) &&
        b.frame <= prev.frame
      ) {
        errors.push(
          `[账本拍网] beats[${i}] frame=${b.frame} 未严格递增（前拍 beats[${i - 1}].frame=${prev.frame}）。`
        );
      }
    }

    if (
      typeof b.timeSec !== 'number' ||
      !Number.isFinite(b.timeSec) ||
      b.timeSec < 0
    ) {
      errors.push(
        `[账本拍网] beats[${i}] timeSec=${String(b.timeSec)} 非法，须为 >= 0 的有限数值。`
      );
    }

    const hasValidBar = Number.isInteger(b.bar);
    if (!hasValidBar) {
      errors.push(`[账本拍网] beats[${i}] bar=${String(b.bar)} 非法，须为整数。`);
    }

    const hasValidBeatInBar = Number.isInteger(b.beatInBar) && b.beatInBar >= 1;
    if (!hasValidBeatInBar) {
      errors.push(
        `[账本拍网] beats[${i}] beatInBar=${String(b.beatInBar)} 非法，须为 >= 1 的整数。`
      );
    }

    if (
      typeof b.isDownbeat !== 'boolean' ||
      (hasValidBeatInBar && b.isDownbeat !== (b.beatInBar === 1))
    ) {
      errors.push(
        `[账本拍网] beats[${i}] isDownbeat=${String(b.isDownbeat)} 与 beatInBar=${String(b.beatInBar)} 不匹配（仅 beatInBar=1 时为 true）。`
      );
    }

    let curBeatsInBarValid = false;
    if (b.beatsInBar !== undefined) {
      if (!Number.isInteger(b.beatsInBar) || b.beatsInBar < 1) {
        errors.push(
          `[账本拍网] beats[${i}] beatsInBar=${String(b.beatsInBar)} 非法，须为 >= 1 的整数。`
        );
      } else {
        curBeatsInBarValid = true;
        if (hasValidBeatInBar && b.beatsInBar < b.beatInBar) {
          errors.push(
            `[账本拍网] beats[${i}] beatInBar=${b.beatInBar} 超出当前小节 beatsInBar=${b.beatsInBar}。`
          );
        }
      }
    }

    let curTimeSigValid = false;
    if (b.timeSignature !== undefined) {
      if (!isValidTimeSignatureTuple(b.timeSignature)) {
        errors.push(
          `[账本拍网] beats[${i}] timeSignature=${JSON.stringify(b.timeSignature)} 非法。`
        );
      } else {
        curTimeSigValid = true;
      }
    }

    if (!hasValidBar || !hasValidBeatInBar) continue;

    if (i === 0) {
      if (b.bar >= 1 && b.beatInBar !== 1) {
        errors.push(
          `[账本拍网] 首拍 beats[0] 位于正式小节 bar=${b.bar} 时须从 beatInBar=1 开始（当前 beatInBar=${b.beatInBar}；弱起拍请使用 bar <= 0）。`
        );
      }
      barExplicitBeatsInBar = curBeatsInBarValid ? b.beatsInBar : undefined;
      barExplicitTimeSig = curTimeSigValid ? b.timeSignature : undefined;
      continue;
    }

    const prev = beats[i - 1];
    if (
      !prev ||
      !Number.isInteger(prev.bar) ||
      !Number.isInteger(prev.beatInBar)
    ) {
      barExplicitBeatsInBar = curBeatsInBarValid ? b.beatsInBar : undefined;
      barExplicitTimeSig = curTimeSigValid ? b.timeSignature : undefined;
      continue;
    }

    if (b.bar === prev.bar) {
      if (b.beatInBar !== prev.beatInBar + 1) {
        errors.push(
          `[账本拍网] 小节 bar=${b.bar} 内拍序不连续：beats[${i - 1}].beatInBar=${prev.beatInBar} -> beats[${i}].beatInBar=${b.beatInBar}。`
        );
      }
      if (curBeatsInBarValid) {
        if (
          barExplicitBeatsInBar !== undefined &&
          b.beatsInBar !== barExplicitBeatsInBar
        ) {
          errors.push(
            `[账本拍网] 小节 bar=${b.bar} 内 beatsInBar 不一致（${barExplicitBeatsInBar} vs ${b.beatsInBar}）。`
          );
        } else {
          barExplicitBeatsInBar = b.beatsInBar;
        }
      } else if (
        barExplicitBeatsInBar !== undefined &&
        b.beatInBar > barExplicitBeatsInBar
      ) {
        errors.push(
          `[账本拍网] beats[${i}] beatInBar=${b.beatInBar} 超出同小节已声明的 beatsInBar=${barExplicitBeatsInBar}。`
        );
      }

      if (curTimeSigValid && b.timeSignature) {
        if (
          barExplicitTimeSig !== undefined &&
          (b.timeSignature[0] !== barExplicitTimeSig[0] ||
            b.timeSignature[1] !== barExplicitTimeSig[1])
        ) {
          errors.push(
            `[账本拍网] 小节 bar=${b.bar} 内 timeSignature 不一致（${barExplicitTimeSig.join('/')} vs ${b.timeSignature.join('/')}）。`
          );
        } else {
          barExplicitTimeSig = b.timeSignature;
        }
      }
    } else {
      if (b.bar !== prev.bar + 1) {
        errors.push(
          `[账本拍网] 小节号跳变不连续：beats[${i - 1}].bar=${prev.bar} -> beats[${i}].bar=${b.bar}（须严格 +1 递增）。`
        );
      }
      if (b.beatInBar !== 1 || b.isDownbeat !== true) {
        errors.push(
          `[账本拍网] 进入新小节 bar=${b.bar}（beats[${i}]）须从 beatInBar=1 且 isDownbeat=true 开始（当前 beatInBar=${b.beatInBar}, isDownbeat=${String(b.isDownbeat)}）。`
        );
      }
      const prevBeatsTarget =
        typeof prev.beatsInBar === 'number' && Number.isInteger(prev.beatsInBar)
          ? prev.beatsInBar
          : barExplicitBeatsInBar;
      if (
        prev.bar > 0 &&
        prevBeatsTarget !== undefined &&
        prev.beatInBar !== prevBeatsTarget
      ) {
        errors.push(
          `[账本拍网] 小节 bar=${prev.bar} 声明 beatsInBar=${prevBeatsTarget}，但在 beatInBar=${prev.beatInBar} 处提前换入小节 bar=${b.bar}。`
        );
      }
      barExplicitBeatsInBar = curBeatsInBarValid ? b.beatsInBar : undefined;
      barExplicitTimeSig = curTimeSigValid ? b.timeSignature : undefined;
    }
  }

  return errors;
}

const INITIAL_GRID_PATH = path.resolve(
  process.cwd(),
  'src/data/timeline.grid.json'
);
const INITIAL_ENV_PATH = path.resolve(
  process.cwd(),
  'src/data/audio.envelopes.json'
);
const INITIAL_GRID_DISK_SHA = fs.existsSync(INITIAL_GRID_PATH)
  ? fileSha256(INITIAL_GRID_PATH)
  : '';
const INITIAL_ENV_DISK_SHA = fs.existsSync(INITIAL_ENV_PATH)
  ? fileSha256(INITIAL_ENV_PATH)
  : '';
const INITIAL_GRID_MEM_SHA = sha256(JSON.stringify(timelineGrid));

// 建账时同时记录原件和有效内容。换行、注释、手工修词轴或手工/工具重排拍网均无需重跑 Whisper 听写。
function auditLedger(
  root: string,
  errors: string[],
  warnings: string[]
): TimelineGridData {
  let activeGrid: TimelineGridData = timelineGrid;
  const errorsBeforeAudit = errors.length;
  try {
    if (fs.existsSync(path.join(root, '_work/.ledger.undo.json')))
      throw new Error('上次发布中断，需要恢复账本。');

    const gridPath = path.resolve(root, 'src/data/timeline.grid.json');
    const envPath = path.resolve(root, 'src/data/audio.envelopes.json');
    const gridInMemoryMutated =
      sha256(JSON.stringify(timelineGrid)) !== INITIAL_GRID_MEM_SHA;
    const currentGridSha = fs.existsSync(gridPath) ? fileSha256(gridPath) : '';
    const currentEnvSha = fs.existsSync(envPath) ? fileSha256(envPath) : '';

    if (
      !gridInMemoryMutated &&
      fs.existsSync(gridPath) &&
      (gridPath !== INITIAL_GRID_PATH || currentGridSha !== INITIAL_GRID_DISK_SHA)
    ) {
      activeGrid = JSON.parse(
        fs.readFileSync(gridPath, 'utf8')
      ) as TimelineGridData;
    }
    const activeEnvelopes: AudioEnvelopesData =
      fs.existsSync(envPath) &&
      (envPath !== INITIAL_ENV_PATH || currentEnvSha !== INITIAL_ENV_DISK_SHA)
        ? (JSON.parse(fs.readFileSync(envPath, 'utf8')) as AudioEnvelopesData)
        : audioEnvelopes;

    const n = activeGrid.totalFrames;
    const reportFile = path.join(root, '_work/ledger_report.json');
    const migrate =
      '[账本] 缺少建账记录。新曲请运行 npm run ledger。旧曲如已校时，确认文件同源后可用 npm run ledger -- --adopt-timing 保留原轴。';
    if (!fs.existsSync(reportFile)) {
      errors.push(migrate);
      return activeGrid;
    }
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    if (report.aligned !== true || report.pausedForLyricsCheck !== false) {
      errors.push('[账本] 尚无完整对齐结果，请核对歌词并运行 npm run ledger。');
      return activeGrid;
    }
    if (!report.masterSha256 || !report.envelopesSha256 || !report.gridSha256) {
      errors.push(migrate);
      return activeGrid;
    }
    if (
      report.masterSha256 !==
      fileSha256(path.join(root, 'public/audio/master.wav'))
    )
      errors.push('[账本] public/audio/master.wav 与报告不匹配，请确认母带。');
    if (report.envelopesSha256 !== currentEnvSha)
      errors.push(
        '[账本] src/data/audio.envelopes.json 与报告不匹配，请核对包络。'
      );
    const src = path.join(root, '_work/raw_lyrics.txt');
    const raw = fs.existsSync(src) ? fs.readFileSync(src) : Buffer.alloc(0);
    const lyrics = raw
      .toString('utf8')
      .split(/\r\n?|\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'))
      .join('\n');
    if (
      report.lyricsSourceSha256 !== sha256(raw) &&
      report.lyricsContentSha256 !== sha256(lyrics)
    )
      errors.push('[账本] _work/raw_lyrics.txt 歌词已改变，请核对并重新建账。');

    const gridDiffers =
      gridInMemoryMutated || report.gridSha256 !== currentGridSha;
    if (gridDiffers) {
      const {songTitle, durationSec, lines} = activeGrid;
      const text = (Array.isArray(lines) ? lines : []).map((l) => [
        l.id,
        l.text,
        (Array.isArray(l.words) ? l.words : []).map((w) => [w.id, w.text]),
      ]);
      if (
        report.gridTextSha256 !== sha256(JSON.stringify(text)) ||
        songTitle !== report.songTitle ||
        durationSec !== report.durationSec
      ) {
        errors.push(
          report.gridTextSha256
            ? '[账本] 时间表的文字或曲目基础信息与报告不符。请核对文件，保留人工修轴副本。'
            : migrate
        );
      }
    }

    errors.push(
      ...validateBeatGridInvariants(
        activeGrid.beats,
        activeGrid.timeSignature,
        activeGrid.bpm,
        n
      )
    );

    if (
      !Number.isInteger(n) ||
      n <= 0 ||
      [activeGrid, activeEnvelopes, report].some(
        (v) => v.totalFrames !== n || v.fps !== 60
      )
    )
      errors.push('[账本] 报告、时间表和包络的帧率或总帧数不一致。');
    for (const k of [
      'kick',
      'snare',
      'hihat',
      'bass',
      'accompaniment',
      'vocal',
      'vocalPitch',
    ] as const) {
      const ch = activeEnvelopes[k];
      if (!Array.isArray(ch) || ch.length !== n || !ch.every(Number.isFinite))
        errors.push(`[账本] ${k} 通道数据无效，应为 ${n} 帧。`);
    }
    for (const line of Array.isArray(activeGrid.lines) ? activeGrid.lines : []) {
      if (
        !Array.isArray(line?.words) ||
        [line, ...line.words].some(
          (x) =>
            !x ||
            !Number.isInteger(x.startFrame) ||
            !Number.isInteger(x.endFrame) ||
            x.startFrame < 0 ||
            x.startFrame >= x.endFrame ||
            x.endFrame > n
        )
      )
        errors.push(
          `[账本] ${line?.id ?? 'unknown'} 的词句超出有效时间，请修正起止帧。`
        );
    }

    if (gridDiffers && errors.length === errorsBeforeAudit) {
      warnings.push(
        '[校时] 采用已编辑的 timeline.grid.json（词轴或拍网已调整），原报告仍记录建账时的基准。'
      );
    }
  } catch (e) {
    errors.push(
      `[账本] 无法核实当前输入，请检查文件并保留已校时副本。${String(e)}`
    );
  }
  return activeGrid;
}

export function runPreflight(options: PreflightOptions = {}): PreflightResult {
  const projectRoot = options.projectRoot ?? process.cwd();
  const allLocked =
    SECTIONS_MANIFEST.length > 0 && SECTIONS_MANIFEST.every((s) => s.locked);
  const stage: PreflightStage =
    options.stage ??
    (options.targetSceneId ? 'scene' : allLocked ? 'full' : 'graybox');

  const errors: string[] = [];
  const warnings: string[] = [];

  const activeGrid = auditLedger(projectRoot, errors, warnings);
  const activeLines = Array.isArray(activeGrid.lines)
    ? activeGrid.lines
    : timelineGrid.lines;
  const activeTotalFrames =
    Number.isInteger(activeGrid.totalFrames) && activeGrid.totalFrames > 0
      ? activeGrid.totalFrames
      : timelineGrid.totalFrames;
  if (stage === 'scene' && !options.targetSceneId) errors.push('[段落门禁] 请传 --scene <id>。');
  if (stage === 'full') {
    if (options.allowPartial) errors.push('[交付] 完整输出不允许 --allow-partial。试剪请用 npm run render:firstcut -- --allow-partial。');
    if (!allLocked) errors.push('[交付] 确认切段后将各段 locked 设为 true。试剪可用 npm run render:firstcut -- --allow-partial。');
  }
  errors.push(...auditRemotionDependencies(projectRoot));
  const fontAudit = auditFontAssets(projectRoot, {lines: activeLines});
  errors.push(...fontAudit.errors);
  warnings.push(...fontAudit.warnings);

  if (SECTIONS_MANIFEST.length === 0) {
    errors.push('[清单门禁] SECTIONS_MANIFEST 为空，MainPV 将输出黑屏。');
  } else {
    const seenIds = new Set<string>();
    for (const sec of SECTIONS_MANIFEST) {
      if (!/^[A-Za-z0-9\u4e00-\u9fff-]+$/.test(sec.id)) errors.push(`[清单] ${sec.id} 须是有效的 Remotion 组合名，仅用汉字、英文、数字或连字符。`);
      if (seenIds.has(sec.id)) {
        errors.push(`[清单门禁] 段落 ID "${sec.id}" 重复。`);
      }
      seenIds.add(sec.id);
      if (!Number.isInteger(sec.startFrame) || sec.startFrame < 0) {
        errors.push(`[清单门禁] 段落 "${sec.id}" startFrame (${sec.startFrame}) 非法。`);
      }
      if (!Number.isInteger(sec.durationInFrames) || sec.durationInFrames <= 0) {
        errors.push(
          `[清单门禁] 段落 "${sec.id}" durationInFrames (${sec.durationInFrames}) 须为正整数。`
        );
      }
    }

    const sorted = [...SECTIONS_MANIFEST].sort((a, b) => a.startFrame - b.startFrame);
    if (sorted[0].startFrame !== 0) {
      errors.push(
        `[时间轴门禁] 首段 "${sorted[0].id}" 必须从第 0 帧开始 (当前 ${sorted[0].startFrame})。`
      );
    }

    let cursor = 0;
    for (const sec of sorted) {
      if (sec.startFrame > cursor) {
        errors.push(
          `[时间轴门禁] 段落 "${sec.id}" 前存在黑屏空隙 [${cursor}, ${sec.startFrame})。`
        );
      } else if (sec.startFrame < cursor) {
        errors.push(
          `[时间轴门禁] 段落 "${sec.id}" 与前段帧重叠 [${sec.startFrame}, ${cursor})。`
        );
      }
      cursor = sec.startFrame + Math.max(0, sec.durationInFrames);
    }

    if (cursor < activeTotalFrames) {
      errors.push(
        `[时间轴门禁] 段落总覆盖结束帧 (${cursor}) 早于音频总帧数 (${activeTotalFrames})，尾部漏覆盖 ${activeTotalFrames - cursor} 帧。`
      );
    } else if (cursor > activeTotalFrames) {
      const preview = stage === 'graybox' || stage === 'scene';
      (preview ? warnings : errors).push(`[时间轴] 最后一段超出时间表 ${cursor - activeTotalFrames} 帧，全曲合流前请统一终点。`);
    }

    // 跨句切点硬门禁（刻意 L-Cut 置 allowVocalOverlap: true 即一键放行）
    errors.push(
      ...detectMidLineCuts(sorted, activeLines, activeTotalFrames)
    );

    const scenesDir = path.join(projectRoot, 'src', 'scenes');
    const checkSceneRegistration = (secId: string) => {
      const hasRegistered = Boolean(SCENE_REGISTRY[secId]);
      const hasDir = fs.existsSync(path.join(scenesDir, secId));
      if (!hasRegistered) {
        if (options.allowPartial && stage !== 'full') {
          warnings.push(`[施工中] "${secId}" 使用占位画面。含占位的测速不能代表完工后的负载。`);
          return;
        }
        errors.push(`[注册表门禁] 段落 "${secId}" 尚未注册进 src/scenes/registry.ts。`);
        if (!hasDir) {
          errors.push(`[段落门禁] 缺少段落目录: src/scenes/${secId}/。`);
        }
      } else if (!hasDir) {
        warnings.push(
          `[段落目录提示] 段落 "${secId}" 已注册进 registry.ts，但无同名目录 src/scenes/${secId}/（按单文件或共享组件模式放行）。`
        );
      }
    };

    if (stage === 'scene' && options.targetSceneId) {
      const target = SECTIONS_MANIFEST.find((s) => s.id === options.targetSceneId);
      if (!target) {
        errors.push(`[段落门禁] 目标段落 "${options.targetSceneId}" 未在 SECTIONS_MANIFEST 定义。`);
      } else {
        checkSceneRegistration(target.id);
      }
    } else if (stage === 'full' || stage === 'draft') {
      for (const sec of sorted) {
        checkSceneRegistration(sec.id);
      }
    }
  }

  if (options.logReport !== false) {
    for (const w of warnings) console.warn(w);
    for (const e of errors) console.error(e);
  }
  return {stage, errors, warnings};
}

const entryArg = process.argv[1] ?? '';
if (entryArg.endsWith('preflight.ts') || entryArg.endsWith('preflight.js')) {
  const rawStage = parseCliArg('--stage');
  const stage: PreflightStage | undefined =
    rawStage === 'graybox' || rawStage === 'scene' || rawStage === 'draft' || rawStage === 'full'
      ? rawStage
      : undefined;
  if (!stage && process.argv.includes('--stage')) throw new Error('请选择 graybox、scene、draft 或 full。');
  const t0 = performance.now();
  const res = runPreflight({
    stage,
    targetSceneId: parseCliArg('--scene'),
    allowPartial: process.argv.includes('--allow-partial'),
    logReport: true,
  });
  const ms = (performance.now() - t0).toFixed(1);
  if (res.errors.length > 0) {
    console.error(
      `[Preflight Blocked] stage=${res.stage} | ${ms}ms | ${res.errors.length} 项阻断错误。`
    );
    process.exit(1);
  }
  console.log(
    `[Preflight OK] stage=${res.stage} | ${ms}ms | 通过 (${res.warnings.length} 项提示)。`
  );
}
