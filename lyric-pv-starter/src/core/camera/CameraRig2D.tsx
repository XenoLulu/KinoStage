import React from 'react';
import {AbsoluteFill} from 'remotion';

export type CameraRig2DProps = {
  zoom?: number;
  panX?: number;
  panY?: number;
  rotateDeg?: number;
  transformOrigin?: string;
  children: React.ReactNode;
};

/**
 * 纯几何 2D 镜头变换容器（不含任何风格或幅度限制）
 * 注意：故意不设置 willChange: 'transform'，防止浏览器将子层缓存为 1x 位图纹理导致 zoom > 1 推镜时大字边缘模糊。
 */
export const CameraRig2D: React.FC<CameraRig2DProps> = ({
  zoom = 1,
  panX = 0,
  panY = 0,
  rotateDeg = 0,
  transformOrigin = '50% 50%',
  children,
}) => {
  return (
    <AbsoluteFill
      style={{
        transform: `translate3d(${panX.toFixed(2)}px, ${panY.toFixed(2)}px, 0) scale(${zoom.toFixed(4)}) rotate(${rotateDeg.toFixed(2)}deg)`,
        transformOrigin,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};
