export type EnvelopeChannel =
  | 'kick'
  | 'snare'
  | 'hihat'
  | 'bass'
  | 'accompaniment'
  | 'vocal'
  | 'vocalPitch';

export type MeterMode = 'constant' | 'variable' | 'low_confidence';

export interface MeterSectionSpec {
  startFrame: number;
  startBar: number;
  timeSignature: [number, number];
}

export interface BeatPoint {
  index: number;
  bar: number;
  beatInBar: number;
  beatsInBar?: number;
  timeSignature?: [number, number];
  timeSec: number;
  frame: number;
  isDownbeat: boolean;
}

export interface LyricWordItem {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
}

export interface LyricLineItem {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
  words: LyricWordItem[];
}

export interface TimelineGridData {
  songTitle: string;
  fps: number;
  durationSec: number;
  totalFrames: number;
  bpm: number;
  timeSignature: [number, number];
  meterMode?: MeterMode;
  meterConfidence?: number;
  meterSections?: MeterSectionSpec[];
  beats: BeatPoint[];
  lines: LyricLineItem[];
}

export interface AudioEnvelopesData {
  fps: number;
  totalFrames: number;
  kick: number[];
  snare: number[];
  hihat: number[];
  bass: number[];
  accompaniment: number[];
  vocal: number[];
  vocalPitch: number[];
}

export interface LyricTimingOptions {
  /** 句级在场窗口视觉提前量（帧）：默认 0，仅扩展整句在场区间，绝不提前单字真实发声帧 */
  leadFrames?: number;
  /** 句级在场窗口余韵延长量（帧）：默认 0 */
  trailFrames?: number;
  /** 单字发声可选预判提前量（帧）：默认严格为 0（字随声同步），仅特殊预判动效按需显式指定 */
  wordLeadFrames?: number;
}

export interface ShiftedLyricWord {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
  rawStartFrame: number;
  rawEndFrame: number;
}

export interface ShiftedLyricLine {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
  rawStartFrame: number;
  rawEndFrame: number;
  /** 该句在全曲中的全局稳定序号 (0, 1, 2...) */
  globalIndex: number;
  /** 与上一句真实收音结束帧之间的气口间隔帧数（首句为距第 0 帧的导音帧数；重叠时可为负数） */
  gapBeforeFrames: number;
  words: ShiftedLyricWord[];
}

export interface SectionLyricLine extends ShiftedLyricLine {
  /** 该句在当前段落内的稳定局部序号 (0, 1, 2...) */
  indexInSection: number;
  /** 当前段落内包含的歌词总句数 */
  totalInSection: number;
}

export interface ActiveLyricLine extends ShiftedLyricLine {
  /** 当前帧同屏同时在场的句子总数 */
  concurrentCount: number;
  /** 当前句在同屏在场句子中的稳定排序序号 (0, 1, 2...) */
  stackIndex: number;
  /** 当前句在场生命周期归一化进度 [0, 1] */
  lineProgress: number;
}

export interface WordTimingState {
  /** 整句是否已进入画面窗口（含 leadFrames 预进场期） */
  shown: boolean;
  /** 该字/词是否已到达真实发声帧 */
  on: boolean;
  /** 该字/词持续发声归一化进度 [0, 1] */
  progress: number;
  /** 发声瞬间的无状态指数冲击衰减值 (1 -> 0)，适合驱动物理弹性、空间位移或发光瞬态 */
  hit: number;
}

export interface MusicalPosition {
  bar: number;
  beatInBar: number;
  beatsInBar: number;
  timeSignature: [number, number];
  framesSinceBeat: number;
  beatProgress: number;
  isBeatFlash: boolean;
  isDownbeatFlash: boolean;
}
