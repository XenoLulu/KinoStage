import React from 'react';
import {useSceneTime} from '../../data/ledger.hooks';

export type LyricSlotProps = {
  /** 全曲全局进入帧（直接传入 linesInSection / activeLines 的 ln.startFrame 即可） */
  enterFrame: number;
  /** 全曲全局退场帧（左闭右开 [enterFrame, exitFrame)，直接传入 ln.endFrame 即可） */
  exitFrame: number;
  style?: React.CSSProperties;
  children:
    | React.ReactNode
    | ((slotLocalFrame: number, durationInFrames: number) => React.ReactNode);
};

/**
 * 纯白板时间窗口插槽（左闭右开 [enterFrame, exitFrame)，自动对齐全曲 globalFrame）
 * - 不传 style 时返回 Fragment，可无损嵌入 HTML / SVG / Three.js 3D 节点树；
 * - 显式传入 style 时包裹定位容器应用样式。
 */
export const LyricSlot: React.FC<LyricSlotProps> = ({
  enterFrame,
  exitFrame,
  style,
  children,
}) => {
  const {globalFrame} = useSceneTime();
  if (globalFrame < enterFrame || globalFrame >= exitFrame) return null;

  const slotLocalFrame = globalFrame - enterFrame;
  const duration = Math.max(1, exitFrame - enterFrame);
  const content =
    typeof children === 'function'
      ? children(slotLocalFrame, duration)
      : children;

  if (style === undefined) {
    return <>{content}</>;
  }

  return <div style={style}>{content}</div>;
};
