import timeline from '../data/timeline.grid.json';

export type SceneProps = {
  sectionStartFrame: number;
  sectionDurationInFrames: number;
};

export type SectionSpec = {
  id: string;
  label: string;
  startFrame: number;
  durationInFrames: number;
  /** 卡口 2（节奏灰模确认）通过后置为 true，锁定时间边界 */
  locked: boolean;
  /** 可选：显式放行尾音拖长跨拍硬切（L-Cut / J-Cut）或双声部叠唱切镜，豁免 preflight 跨词腰斩拦截 */
  allowVocalOverlap?: boolean;
  /** 自由记录与用户沟通敲定的本段落创意演进与切点交接锚点（不设固定情绪分类标签） */
  creativeNote?: string;
};

/**
 * 初始占位切片跟随账本全长。拍板后由 AI 根据沟通方案覆写。
 */
export const SECTIONS_MANIFEST: SectionSpec[] = [
  {
    id: '01-intro',
    label: '01 Intro',
    startFrame: 0,
    durationInFrames: timeline.totalFrames,
    locked: false,
    creativeNote: '',
  },
];
