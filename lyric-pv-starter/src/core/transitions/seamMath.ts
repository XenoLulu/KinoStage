/**
 * 跨独立缓存切片的纯无量纲连续运动学工具（零风格绑定 · 零跨目录耦合 · 100% 兼容 -c:v copy 秒合）
 *
 * 原理：
 * 相邻两个物理隔离段落 Scene A [startA, cutFrame) 与 Scene B [cutFrame, endB) 均以全曲 globalFrame 驱动。
 * 围绕切点 cutFrame 建立统一相对帧坐标 dt = globalFrame - cutFrame，即可在不产生时间轴重叠的前提下共享连续进度与峰值切线速度。
 */

export interface CutWindowState {
  /** 当前帧是否处于 [cutFrame - preFrames, cutFrame + postFrames) 交接窗口内 */
  active: boolean;
  /** 距切点的有符号帧偏移（切点前 < 0，切点首帧 === 0，切点后 > 0） */
  dt: number;
  /** 跨越整个 [cutFrame - preFrames .. cutFrame + postFrames] 的连续归一化进度 [0, 1] */
  progress: number;
  /** 当前帧是否位于切点之前（前一段尾部） */
  isPreCut: boolean;
  /** 前半程 [-preFrames .. 0] 归一化进度 [0, 1] */
  preProgress: number;
  /** 后半程 [0 .. postFrames] 归一化进度 [0, 1] */
  postProgress: number;
}

export interface Rect2D {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/**
 * 计算围绕段落切点 cutFrame 的跨切片统一时间窗状态
 */
export function getCutWindow(
  globalFrame: number,
  cutFrame: number,
  preFrames: number,
  postFrames: number
): CutWindowState {
  const safePre = Math.max(1, Math.round(preFrames));
  const safePost = Math.max(1, Math.round(postFrames));
  const dt = globalFrame - cutFrame;
  const total = safePre + safePost;

  return {
    active: dt >= -safePre && dt < safePost,
    dt,
    progress: clamp01((dt + safePre) / total),
    isPreCut: dt < 0,
    preProgress: clamp01((dt + safePre) / safePre),
    postProgress: clamp01(dt / safePost),
  };
}

/**
 * 段尾出镜单调加速曲线 [0, 1]：从静止平滑启动，在切点 (u = 1) 达到峰值瞬时速度（绝不在切点前减速停死）
 */
export function relayOut(u: number, power = 2.4): number {
  const p = Math.max(1, power);
  return Math.pow(clamp01(u), p);
}

/**
 * 段首入镜阻尼刹停曲线 [0, 1]：在切点首帧 (u = 0) 以峰值瞬时速度接棒冲入，平滑阻尼归零至稳态 (u = 1)
 */
export function relayIn(u: number, power = 2.4): number {
  const p = Math.max(1, power);
  return 1 - Math.pow(1 - clamp01(u), p);
}

/**
 * C1 速度严格连续的跨切点位移/角度接力偏移量：
 * - 前段尾部 (dt < 0)：从 0 单调加速推至切点边界的 outTravel；
 * - 后段头部 (dt >= 0)：自动按 postFrames / preFrames 匹配切点一阶导数（进出切点每帧速度 100% 相等），从反向偏移阻尼回落至 0。
 */
export function relayContinuousOffset(
  dt: number,
  preFrames: number,
  postFrames: number,
  outTravel: number,
  power = 2.4
): number {
  const safePre = Math.max(1, preFrames);
  const safePost = Math.max(1, postFrames);
  const p = Math.max(1, power);

  if (dt <= -safePre || dt >= safePost) return 0;

  if (dt < 0) {
    const u = clamp01((dt + safePre) / safePre);
    return outTravel * Math.pow(u, p);
  }

  const inAmplitude = -outTravel * (safePost / safePre);
  const v = clamp01(dt / safePost);
  return inAmplitude * Math.pow(1 - v, p);
}

/**
 * 跨切点几何框体对齐插值（适用于局部视窗与全屏舞台之间的比例/位置平滑咬合）
 */
export function lerpRect(from: Rect2D, to: Rect2D, u: number): Rect2D {
  const t = clamp01(u);
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    width: from.width + (to.width - from.width) * t,
    height: from.height + (to.height - from.height) * t,
  };
}
