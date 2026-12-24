import {useCurrentFrame} from 'remotion';
import {useStageTimeContext} from '../core/stage/StageShell';
import rawAudioEnvelopes from './audio.envelopes.json';
import rawTimelineGrid from './timeline.grid.json';
import type {
  ActiveLyricLine,
  AudioEnvelopesData,
  BeatPoint,
  EnvelopeChannel,
  LyricLineItem,
  LyricTimingOptions,
  LyricWordItem,
  MeterMode,
  MeterSectionSpec,
  MusicalPosition,
  SectionLyricLine,
  ShiftedLyricLine,
  TimelineGridData,
  WordTimingState,
} from './ledger.types';

export type {
  ActiveLyricLine,
  AudioEnvelopesData,
  BeatPoint,
  EnvelopeChannel,
  LyricLineItem,
  LyricTimingOptions,
  LyricWordItem,
  MeterMode,
  MeterSectionSpec,
  MusicalPosition,
  SectionLyricLine,
  ShiftedLyricLine,
  ShiftedLyricWord,
  TimelineGridData,
  WordTimingState,
} from './ledger.types';

export const timelineGrid = rawTimelineGrid as unknown as TimelineGridData;
export const audioEnvelopes = rawAudioEnvelopes as unknown as AudioEnvelopesData;

interface IndexedLyricLine {
  line: LyricLineItem;
  globalIndex: number;
  gapBeforeFrames: number;
}

const INDEXED_LINES: ReadonlyArray<IndexedLyricLine> = timelineGrid.lines.map(
  (ln, idx, arr) => ({
    line: ln,
    globalIndex: idx,
    gapBeforeFrames:
      idx === 0 ? ln.startFrame : ln.startFrame - arr[idx - 1].endFrame,
  })
);

interface BarMeterMeta {
  beatsInBar: number;
  timeSignature: [number, number];
}

interface RawBarAccumulator {
  firstFrame: number;
  firstBeat: number;
  maxBeat: number;
  explicitBeatsInBar?: number;
  explicitTimeSig?: [number, number];
}

interface MeterIndex {
  beatsRef: ReadonlyArray<BeatPoint>;
  beatsLen: number;
  timeSigRef: unknown;
  sectionsRef: unknown;
  modeRef: MeterMode | undefined;
  fallbackMeta: BarMeterMeta;
  barMetaMap: Map<number, BarMeterMeta>;
  variableMeter: boolean;
}

function buildMeterIndex(): MeterIndex {
  const fallbackNum = Math.max(
    1,
    Math.round(Number(timelineGrid.timeSignature?.[0]) || 4)
  );
  const fallbackDen = Math.max(
    1,
    Math.round(Number(timelineGrid.timeSignature?.[1]) || 4)
  );
  const fallbackMeta: BarMeterMeta = {
    beatsInBar: fallbackNum,
    timeSignature: [fallbackNum, fallbackDen],
  };

  const sortedSections: MeterSectionSpec[] = Array.isArray(
    timelineGrid.meterSections
  )
    ? timelineGrid.meterSections
        .filter(
          (s): s is MeterSectionSpec =>
            Boolean(s) &&
            typeof s.startBar === 'number' &&
            Number.isFinite(s.startBar) &&
            typeof s.startFrame === 'number' &&
            Number.isFinite(s.startFrame) &&
            Array.isArray(s.timeSignature) &&
            s.timeSignature.length === 2 &&
            Number(s.timeSignature[0]) >= 1 &&
            Number(s.timeSignature[1]) >= 1
        )
        .map((s) => ({
          startFrame: Math.round(s.startFrame),
          startBar: Math.round(s.startBar),
          timeSignature: [
            Math.max(1, Math.round(s.timeSignature[0])),
            Math.max(1, Math.round(s.timeSignature[1])),
          ] as [number, number],
        }))
        .sort((a, b) =>
          a.startBar !== b.startBar
            ? a.startBar - b.startBar
            : a.startFrame - b.startFrame
        )
    : [];

  const findActiveSection = (
    bar: number,
    firstBeatFrame: number
  ): MeterSectionSpec | undefined => {
    let matched: MeterSectionSpec | undefined;
    for (let i = 0; i < sortedSections.length; i++) {
      const sec = sortedSections[i];
      if (sec.startBar <= bar || sec.startFrame <= firstBeatFrame) {
        matched = sec;
      }
    }
    if (!matched && bar <= 0 && sortedSections.length > 0) {
      return sortedSections[0];
    }
    return matched;
  };

  const beats = Array.isArray(timelineGrid.beats) ? timelineGrid.beats : [];
  const rawBars = new Map<number, RawBarAccumulator>();
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (!b || !Number.isFinite(b.bar)) continue;
    const barNum = Math.round(b.bar);
    const beatNum = Math.max(1, Math.round(Number(b.beatInBar) || 1));
    const frameNum = Math.round(Number(b.frame) || 0);
    let acc = rawBars.get(barNum);
    if (!acc) {
      acc = {
        firstFrame: frameNum,
        firstBeat: beatNum,
        maxBeat: beatNum,
      };
      rawBars.set(barNum, acc);
    } else {
      if (frameNum < acc.firstFrame) acc.firstFrame = frameNum;
      if (beatNum < acc.firstBeat) acc.firstBeat = beatNum;
      if (beatNum > acc.maxBeat) acc.maxBeat = beatNum;
    }
    if (
      acc.explicitBeatsInBar === undefined &&
      typeof b.beatsInBar === 'number' &&
      Number.isFinite(b.beatsInBar) &&
      b.beatsInBar >= 1
    ) {
      acc.explicitBeatsInBar = Math.round(b.beatsInBar);
    }
    if (
      acc.explicitTimeSig === undefined &&
      Array.isArray(b.timeSignature) &&
      b.timeSignature.length === 2 &&
      Number(b.timeSignature[0]) >= 1 &&
      Number(b.timeSignature[1]) >= 1
    ) {
      acc.explicitTimeSig = [
        Math.max(1, Math.round(b.timeSignature[0])),
        Math.max(1, Math.round(b.timeSignature[1])),
      ];
    }
  }

  const barKeys = [...rawBars.keys()].sort((a, b) => a - b);
  const lastBar = barKeys.length > 0 ? barKeys[barKeys.length - 1] : undefined;
  const barMetaMap = new Map<number, BarMeterMeta>();
  let prevMeta: BarMeterMeta | undefined;

  for (let i = 0; i < barKeys.length; i++) {
    const barNum = barKeys[i];
    const acc = rawBars.get(barNum)!;
    const isLastBar = barNum === lastBar;
    const activeSection = findActiveSection(barNum, acc.firstFrame);

    let beatsInBar: number;
    if (acc.explicitBeatsInBar !== undefined) {
      beatsInBar = Math.max(acc.maxBeat, acc.explicitBeatsInBar);
    } else if (acc.explicitTimeSig !== undefined) {
      beatsInBar =
        isLastBar && acc.maxBeat < acc.explicitTimeSig[0]
          ? acc.explicitTimeSig[0]
          : acc.maxBeat > 0
            ? acc.maxBeat
            : acc.explicitTimeSig[0];
    } else {
      const prevOrSectionNum = activeSection
        ? activeSection.timeSignature[0]
        : prevMeta
          ? prevMeta.beatsInBar
          : fallbackNum;
      if (
        (isLastBar && acc.maxBeat < prevOrSectionNum) ||
        (barNum <= 0 && acc.firstBeat > 1 && acc.maxBeat < prevOrSectionNum)
      ) {
        beatsInBar = prevOrSectionNum;
      } else {
        beatsInBar = acc.maxBeat > 0 ? acc.maxBeat : prevOrSectionNum;
      }
    }

    let timeSignature: [number, number];
    if (acc.explicitTimeSig !== undefined) {
      timeSignature = acc.explicitTimeSig;
    } else if (activeSection !== undefined) {
      timeSignature =
        acc.explicitBeatsInBar === undefined &&
        beatsInBar === activeSection.timeSignature[0]
          ? activeSection.timeSignature
          : [beatsInBar, activeSection.timeSignature[1]];
    } else if (
      isLastBar &&
      acc.explicitBeatsInBar === undefined &&
      prevMeta !== undefined &&
      acc.maxBeat < prevMeta.beatsInBar
    ) {
      timeSignature = [beatsInBar, prevMeta.timeSignature[1]];
    } else {
      timeSignature = [beatsInBar, fallbackDen];
    }

    const meta: BarMeterMeta = {beatsInBar, timeSignature};
    barMetaMap.set(barNum, meta);
    prevMeta = meta;
  }

  const distinctSigs = new Set<string>();
  for (const sec of sortedSections) {
    distinctSigs.add(`${sec.timeSignature[0]}/${sec.timeSignature[1]}`);
  }
  for (const meta of barMetaMap.values()) {
    distinctSigs.add(`${meta.timeSignature[0]}/${meta.timeSignature[1]}`);
  }

  return {
    beatsRef: beats,
    beatsLen: beats.length,
    timeSigRef: timelineGrid.timeSignature,
    sectionsRef: timelineGrid.meterSections,
    modeRef: timelineGrid.meterMode,
    fallbackMeta,
    barMetaMap,
    variableMeter:
      timelineGrid.meterMode === 'variable' || distinctSigs.size > 1,
  };
}

let cachedMeterIndex: MeterIndex = buildMeterIndex();

function getMeterIndex(): MeterIndex {
  const beats = timelineGrid.beats;
  if (
    cachedMeterIndex.beatsRef !== beats ||
    cachedMeterIndex.beatsLen !== (Array.isArray(beats) ? beats.length : 0) ||
    cachedMeterIndex.timeSigRef !== timelineGrid.timeSignature ||
    cachedMeterIndex.sectionsRef !== timelineGrid.meterSections ||
    cachedMeterIndex.modeRef !== timelineGrid.meterMode
  ) {
    cachedMeterIndex = buildMeterIndex();
  }
  return cachedMeterIndex;
}

export function isVariableMeter(): boolean {
  return getMeterIndex().variableMeter;
}

export function getBeatFrame(bar: number, beatInBar = 1): number {
  const found = timelineGrid.beats.find(
    (b) => b.bar === bar && b.beatInBar === beatInBar
  );
  return found ? found.frame : 0;
}

export function getMusicalPosition(globalFrame: number): MusicalPosition {
  const meterIdx = getMeterIndex();
  const beats = timelineGrid.beats;
  if (beats.length === 0) {
    return {
      bar: 1,
      beatInBar: 1,
      beatsInBar: meterIdx.fallbackMeta.beatsInBar,
      timeSignature: meterIdx.fallbackMeta.timeSignature,
      framesSinceBeat: 0,
      beatProgress: 0,
      isBeatFlash: false,
      isDownbeatFlash: false,
    };
  }

  const defaultSpan = Math.max(
    1,
    Math.round(
      (60 / Math.max(20, timelineGrid.bpm || 120)) * (timelineGrid.fps || 60)
    )
  );

  // 首拍到来前的导音区间：向前逆推弱起虚拟拍进度，严禁将负帧差截断为 0 导致节拍闪光常亮锁死
  if (globalFrame < beats[0].frame) {
    const first = beats[0];
    const firstSpan =
      beats.length >= 2
        ? Math.max(1, beats[1].frame - first.frame)
        : defaultSpan;
    const firstMeta =
      meterIdx.barMetaMap.get(first.bar) ?? meterIdx.fallbackMeta;
    const firstNum = Math.max(1, firstMeta.beatsInBar);
    const framesUntilFirst = first.frame - globalFrame;
    const stepsBack = Math.max(1, Math.ceil(framesUntilFirst / firstSpan));
    const virtualBeatStart = first.frame - stepsBack * firstSpan;
    const framesSinceVirtual = Math.max(0, globalFrame - virtualBeatStart);
    const firstTotalBeats = (first.bar - 1) * firstNum + (first.beatInBar - 1);
    const virtualTotalBeats = firstTotalBeats - stepsBack;

    return {
      bar: Math.floor(virtualTotalBeats / firstNum) + 1,
      beatInBar: (((virtualTotalBeats % firstNum) + firstNum) % firstNum) + 1,
      beatsInBar: firstNum,
      timeSignature: firstMeta.timeSignature,
      framesSinceBeat: firstSpan,
      beatProgress: Math.min(1, Math.max(0, framesSinceVirtual / firstSpan)),
      isBeatFlash: false,
      isDownbeatFlash: false,
    };
  }

  // O(log N) 二分检索当前所在拍点，消除 60fps 长曲目逐帧线性遍历开销
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beats[mid].frame <= globalFrame) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const current = beats[lo];
  const next = beats[lo + 1];
  const framesSinceBeat = Math.max(0, globalFrame - current.frame);
  const beatSpan = next ? Math.max(1, next.frame - current.frame) : defaultSpan;
  const beatProgress = Math.min(1, Math.max(0, framesSinceBeat / beatSpan));
  const barMeta = meterIdx.barMetaMap.get(current.bar) ?? meterIdx.fallbackMeta;

  return {
    bar: current.bar,
    beatInBar: current.beatInBar,
    beatsInBar: barMeta.beatsInBar,
    timeSignature: barMeta.timeSignature,
    framesSinceBeat,
    beatProgress,
    isBeatFlash: framesSinceBeat <= 3,
    isDownbeatFlash: current.isDownbeat && framesSinceBeat <= 4,
  };
}

export function getEnvelopeValue(
  channel: EnvelopeChannel,
  globalFrame: number
): number {
  const arr = audioEnvelopes[channel];
  if (!arr || arr.length === 0) return 0;
  const clamped = Math.max(0, Math.min(arr.length - 1, Math.floor(globalFrame)));
  return arr[clamped] ?? 0;
}

/**
 * 读取带物理阻尼释放余韵的无状态包络脉冲值 [0, 1]
 * 采用有界回溯窗口（默认 24 帧）计算瞬时冲顶 + 指数回落，100% 满足随机跳帧与多进程渲染确定性，
 * 根治原始 60fps STFT 瞬态峰值仅 1~2 帧宽导致的画面高频单帧抽搐。
 */
export function getEnvelopePulse(
  channel: EnvelopeChannel,
  globalFrame: number,
  releaseFrames = 9,
  lookbackFrames = 24
): number {
  const arr = audioEnvelopes[channel];
  if (!arr || arr.length === 0) return 0;
  const cur = Math.max(0, Math.min(arr.length - 1, Math.floor(globalFrame)));
  const start = Math.max(0, cur - Math.max(1, Math.floor(lookbackFrames)));
  const tau = Math.max(1, releaseFrames);

  let pulsed = 0;
  for (let f = start; f <= cur; f++) {
    const val = arr[f] ?? 0;
    const decayed = val * Math.exp(-(cur - f) / tau);
    if (decayed > pulsed) {
      pulsed = decayed;
    }
  }
  return pulsed;
}

function applyTimingShift(
  entry: IndexedLyricLine,
  options?: LyricTimingOptions
): ShiftedLyricLine {
  const ln = entry.line;
  const leadFrames = Math.max(0, options?.leadFrames ?? 0);
  const trailFrames = Math.max(0, options?.trailFrames ?? 0);
  const wordLeadFrames = Math.max(0, options?.wordLeadFrames ?? 0);

  const startFrame = Math.max(0, ln.startFrame - leadFrames);
  const endFrame = Math.max(startFrame + 1, ln.endFrame + trailFrames);

  return {
    id: ln.id,
    text: ln.text,
    startFrame,
    endFrame,
    rawStartFrame: ln.startFrame,
    rawEndFrame: ln.endFrame,
    globalIndex: entry.globalIndex,
    gapBeforeFrames: entry.gapBeforeFrames,
    words: ln.words.map((w) => {
      const ws = Math.max(0, w.startFrame - wordLeadFrames);
      const we = Math.max(ws + 1, w.endFrame);
      return {
        id: w.id,
        text: w.text,
        startFrame: ws,
        endFrame: we,
        rawStartFrame: w.startFrame,
        rawEndFrame: w.endFrame,
      };
    }),
  };
}

export function getLinesInWindow(
  windowStartFrame: number,
  windowEndFrame: number,
  options?: LyricTimingOptions
): ShiftedLyricLine[] {
  const leadFrames = Math.max(0, options?.leadFrames ?? 0);
  const trailFrames = Math.max(0, options?.trailFrames ?? 0);

  const out: ShiftedLyricLine[] = [];
  for (let i = 0; i < INDEXED_LINES.length; i++) {
    const entry = INDEXED_LINES[i];
    const ln = entry.line;
    const shiftedStart = Math.max(0, ln.startFrame - leadFrames);
    const shiftedEnd = Math.max(shiftedStart + 1, ln.endFrame + trailFrames);
    if (shiftedEnd > windowStartFrame && shiftedStart < windowEndFrame) {
      out.push(applyTimingShift(entry, options));
    }
  }
  return out;
}

export function getActiveLinesAtFrame(
  globalFrame: number,
  options?: LyricTimingOptions
): ActiveLyricLine[] {
  const active = getLinesInWindow(globalFrame, globalFrame + 1, options);
  const count = active.length;
  return active.map((ln, idx) => {
    const span = Math.max(1, ln.endFrame - ln.startFrame);
    const lineProgress = Math.min(
      1,
      Math.max(0, (globalFrame - ln.startFrame) / span)
    );
    return {
      ...ln,
      concurrentCount: count,
      stackIndex: idx,
      lineProgress,
    };
  });
}

/**
 * 计算单字/词的纯物理时序状态（句在场 shown / 真实发声触发 on / 持续进度 progress / 发声瞬态弹性衰减 hit）
 * 不预设任何视觉表现形式，可自由映射至空间位移、缩放、着色器参数、3D 变换或笔画动画。
 */
export function getWordTiming(
  word: Pick<LyricWordItem, 'startFrame' | 'endFrame'>,
  line: Pick<LyricLineItem, 'startFrame'>,
  globalFrame: number,
  hitDecayFrames = 7.5
): WordTimingState {
  const shown = globalFrame >= line.startFrame;
  const on = globalFrame >= word.startFrame;
  const span = Math.max(4, word.endFrame - word.startFrame);
  const progress = Math.min(
    1,
    Math.max(0, (globalFrame - word.startFrame) / span)
  );
  const hit = on
    ? Math.exp(
        -Math.max(0, globalFrame - word.startFrame) /
          Math.max(1, hitDecayFrames)
      )
    : 0;
  return {shown, on, progress, hit};
}

/**
 * 段落场景统一时间与声学上下文 Hook（纯数学物理量，零 UI / 版式倾向）
 * 支持无参调用（自动读取 StageShell 注入的 StageTimeContext）或显式传入起止帧，
 * localFrame 和 sectionProgress 随当前动画循环或定格。无参时，音乐始终跟随段落时钟。
 * 显式传起点时沿用原有换算，传入值代表当前局部动画第 0 帧在全曲中的位置。
 */
export function useSceneTime(
  sectionStartFrame?: number,
  sectionDurationInFrames?: number
) {
  const stageCtx = useStageTimeContext();
  const resolvedStart = sectionStartFrame ?? stageCtx.sectionStartFrame;
  const resolvedDuration =
    sectionDurationInFrames ?? stageCtx.sectionDurationInFrames;

  const localFrame = useCurrentFrame();
  const sectionFrame = stageCtx.sectionFrame ?? localFrame;
  const globalFrame = resolvedStart + (sectionStartFrame === undefined ? sectionFrame : localFrame);
  const sectionProgress =
    resolvedDuration && resolvedDuration > 1
      ? Math.min(1, Math.max(0, localFrame / (resolvedDuration - 1)))
      : 0;

  return {
    localFrame,
    sectionFrame,
    globalFrame,
    /** 当前动画在段落时长内的归一化进度 [0, 1] */
    sectionProgress,
    musicalPos: getMusicalPosition(globalFrame),
    env: (channel: EnvelopeChannel) => getEnvelopeValue(channel, globalFrame),
    pulse: (
      channel: EnvelopeChannel,
      releaseFrames = 9,
      lookbackFrames = 24
    ) => getEnvelopePulse(channel, globalFrame, releaseFrames, lookbackFrames),
    activeLines: (options?: LyricTimingOptions) =>
      getActiveLinesAtFrame(globalFrame, options),
    linesInSection: (
      durationOverride?: number,
      options?: LyricTimingOptions
    ): SectionLyricLine[] => {
      const dur = durationOverride ?? resolvedDuration ?? 0;
      if (dur <= 0) return [];
      const raw = getLinesInWindow(
        resolvedStart,
        resolvedStart + dur,
        options
      );
      const totalInSection = raw.length;
      return raw.map((ln, idx) => ({
        ...ln,
        indexInSection: idx,
        totalInSection,
      }));
    },
    wordTiming: (
      word: Pick<LyricWordItem, 'startFrame' | 'endFrame'>,
      line: Pick<LyricLineItem, 'startFrame'>,
      hitDecayFrames = 7.5
    ) => getWordTiming(word, line, globalFrame, hitDecayFrames),
  };
}
