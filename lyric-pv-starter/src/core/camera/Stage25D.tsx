import React, {createContext, useContext, useMemo} from 'react';
import {AbsoluteFill} from 'remotion';
import {STAGE_HEIGHT, STAGE_WIDTH} from '../../config/stage.constants';

/** 1920 宽画布下等效 35mm 全画幅 50mm 标准镜头像素焦距 ((1920 / 2) / tan(39.6° / 2)) */
export const DEFAULT_FOCAL_PX_50MM = 2666.67;

export interface Stage25DCameraState {
  camX: number;
  camY: number;
  camZ: number;
  focalPx: number;
  focusZ?: number;
  aperture: number;
  maxBlurPx: number;
}

const DEFAULT_CAMERA_25D: Stage25DCameraState = {
  camX: 0,
  camY: 0,
  camZ: 0,
  focalPx: DEFAULT_FOCAL_PX_50MM,
  focusZ: undefined,
  aperture: 0,
  maxBlurPx: 18,
};

const Stage25DContext = createContext<Stage25DCameraState>(DEFAULT_CAMERA_25D);

export interface ProjectedPlaneMetrics {
  visible: boolean;
  translateX: number;
  translateY: number;
  scale: number;
  blurPx: number;
  zIndex: number;
}

/**
 * 纯数学针孔透视平面投影计算（不依赖浏览器 CSS preserve-3d，杜绝 1x 位图纹理缓存导致大字推镜发糊）
 * - z = 0 为基准对焦平面；z > 0 为远景，z < 0 为前景遮挡层；
 * - compensateScale = true 时，相机位于原点 (0,0,0) 下任意深度层均自动 1:1 严丝合缝对齐视口，仅在运镜时产生真实近快远慢视差。
 */
export function projectDepthPlane(
  z: number,
  camera: Stage25DCameraState,
  compensateScale = true
): ProjectedPlaneMetrics {
  const safeFocal = Math.max(100, camera.focalPx);
  const dist = safeFocal + z - camera.camZ;
  if (dist <= safeFocal * 0.04) {
    return {
      visible: false,
      translateX: 0,
      translateY: 0,
      scale: 1,
      blurPx: 0,
      zIndex: Math.round(10000 - z),
    };
  }

  const perspScale = safeFocal / dist;
  const restDist = Math.max(1, safeFocal + z);
  const scale = compensateScale ? restDist / dist : perspScale;
  const translateX = -camera.camX * perspScale;
  const translateY = -camera.camY * perspScale;

  let blurPx = 0;
  if (camera.aperture > 0 && camera.focusZ !== undefined) {
    const rawCoc =
      (camera.aperture * Math.abs(z - camera.focusZ)) / Math.max(100, dist);
    blurPx = Math.min(Math.max(0, camera.maxBlurPx), rawCoc);
  }

  return {
    visible: true,
    translateX,
    translateY,
    scale,
    blurPx,
    zIndex: Math.round(10000 - z),
  };
}

export interface SafeOverscanOptions {
  maxPanX?: number;
  maxPanY?: number;
  maxRollDeg?: number;
  minScale?: number;
  width?: number;
  height?: number;
}

/** 居中旋转时，按全程最大位移（投影后的像素）和最小缩放预留底板。 */
export function computeSafeOverscan(options: SafeOverscanOptions = {}): number {
  const w = Math.max(1, options.width ?? STAGE_WIDTH);
  const h = Math.max(1, options.height ?? STAGE_HEIGHT);
  const dx = 2 * Math.abs(options.maxPanX ?? 0);
  const dy = 2 * Math.abs(options.maxPanY ?? 0);
  const rad = (Math.abs(options.maxRollDeg ?? 0) * Math.PI) / 180;
  const minScale = options.minScale ?? 1;
  if (!(minScale > 0)) throw new RangeError('minScale 须大于 0，缩至 0 时无法铺满画面。');

  // 四角逆投影的最大跨度可能出现在滚转途中。对称性保证第一象限已有全局峰值。
  const span = (a: number, b: number) => {
    const angle = Math.min(rad, Math.atan2(b, a));
    return a * Math.cos(angle) + b * Math.sin(angle);
  };
  // Stage25D 在旋转前平移，CameraRig2D 在旋转后平移，取两种次序的上界。
  const sx = Math.max(span(w, h) + dx, span(w + dx, h + dy)) / w;
  const sy = Math.max(span(h, w) + dy, span(h + dy, w + dx)) / h;
  const raw = Math.max(sx, sy) / minScale;
  return raw > 1 ? Math.ceil(raw * 1.01 * 10000) / 10000 : 1;
}

export interface Stage25DProps {
  camX?: number;
  camY?: number;
  camZ?: number;
  rollDeg?: number;
  focalPx?: number;
  /** 可选：当前对焦平面深度 Z（配合 aperture > 0 实现物理景深与焦点转移 Rack Focus） */
  focusZ?: number;
  /** 景深光圈弥散强度（默认 0 关闭虚化，零滤镜开销） */
  aperture?: number;
  maxBlurPx?: number;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/**
 * 纯几何 2.5D 针孔相机舞台容器（无预设画风，支持文字、图形、抠图与视频同台 Z 轴视差穿插）
 */
export const Stage25D: React.FC<Stage25DProps> = ({
  camX = 0,
  camY = 0,
  camZ = 0,
  rollDeg = 0,
  focalPx = DEFAULT_FOCAL_PX_50MM,
  focusZ,
  aperture = 0,
  maxBlurPx = 18,
  style,
  children,
}) => {
  const camState = useMemo<Stage25DCameraState>(
    () => ({camX, camY, camZ, focalPx, focusZ, aperture, maxBlurPx}),
    [camX, camY, camZ, focalPx, focusZ, aperture, maxBlurPx]
  );

  return (
    <Stage25DContext.Provider value={camState}>
      <AbsoluteFill style={{overflow: 'hidden', isolation: 'isolate', ...style}}>
        <AbsoluteFill
          style={{
            transform:
              Math.abs(rollDeg) > 1e-3
                ? `rotate(${rollDeg.toFixed(3)}deg)`
                : undefined,
            transformOrigin: '50% 50%',
          }}
        >
          {children}
        </AbsoluteFill>
      </AbsoluteFill>
    </Stage25DContext.Provider>
  );
};

export interface DepthPlaneProps {
  /** 空间深度坐标：z = 0 基准面，z > 0 远景，z < 0 前景遮挡 */
  z?: number;
  /** 默认 true：相机在原点时自动还原 1:1 视口尺寸，省去手动放大远景底板 */
  compensateScale?: boolean;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

export const DepthPlane: React.FC<DepthPlaneProps> = ({
  z = 0,
  compensateScale = true,
  style,
  children,
}) => {
  const camera = useContext(Stage25DContext);
  const proj = projectDepthPlane(z, camera, compensateScale);
  if (!proj.visible) return null;

  return (
    <AbsoluteFill
      style={{
        zIndex: proj.zIndex,
        transform: `translate3d(${proj.translateX.toFixed(2)}px, ${proj.translateY.toFixed(2)}px, 0) scale(${proj.scale.toFixed(4)})`,
        transformOrigin: '50% 50%',
        // 焦内 (< 0.35px) 自动跳过 CSS filter，保障 4K 渲染吞吐率
        filter:
          proj.blurPx >= 0.35 ? `blur(${proj.blurPx.toFixed(2)}px)` : undefined,
        ...style,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};
