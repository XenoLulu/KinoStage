import React from 'react';
import {AbsoluteFill, Img, OffthreadVideo, staticFile} from 'remotion';

export type MotionPlateProps = {
  /** 资产文件名或相对 public/assets/ 的路径；自动识别图片 (.png/.jpg/.webp/.avif/.svg) 与视频 (.mp4/.webm/.mov/.m4v/.mkv) */
  plateFile?: string;
  /** 可选：显式指定 public/assets/ 下的子目录（如 'plates' / 'cutouts' / 'overlays' / 'videos'；传 '' 表示 public/assets/ 根目录）。未传时含 '/' 直连 public/assets/<plateFile>，纯文件名默认 public/assets/plates/<plateFile> */
  assetDir?: string;
  scale?: number;
  objectFit?: React.CSSProperties['objectFit'];
  /** 视频可选起始偏移帧（仅当 > 0 时生效） */
  videoStartFrom?: number;
  /** 视频可选结束裁剪帧（仅当四舍五入后 > videoStartFrom 时生效） */
  videoEndAt?: number;
  /** 视频是否按带 Alpha 透明通道解码（默认 false，绝不按目录名猜测；仅 WebM VP8/VP9 Alpha 或 ProRes 4444 透明视频显式置 true） */
  transparent?: boolean;
  /** 视频播放速率（默认 1） */
  playbackRate?: number;
  overlayStyle?: React.CSSProperties;
  style?: React.CSSProperties;
};

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|mkv)$/i;

export function resolvePlateAssetPath(plateFile: string, assetDir?: string): string | null {
  const cleanFile = plateFile.replace(/^\/+/, '');
  if (!cleanFile) return null;

  if (assetDir !== undefined) {
    const cleanDir = assetDir.replace(/^\/+|\/+$/g, '');
    return cleanDir ? `assets/${cleanDir}/${cleanFile}` : `assets/${cleanFile}`;
  }

  return plateFile.includes('/')
    ? `assets/${cleanFile}`
    : `assets/plates/${cleanFile}`;
}

/**
 * 极简薄原语：静态图像 / 帧精确离线解码视频与透明表演层容器
 * - 始终强制 muted 隔离音频，严禁污染 master.wav 唯一声源；
 * - 循环与定格请由调用方直接在外层组合 Remotion 原生 <Loop> / <Freeze>。
 */
export const MotionPlate: React.FC<MotionPlateProps> = ({
  plateFile,
  assetDir,
  scale = 1,
  objectFit = 'cover',
  videoStartFrom = 0,
  videoEndAt,
  transparent = false,
  playbackRate = 1,
  overlayStyle,
  style,
}) => {
  const assetPath = plateFile ? resolvePlateAssetPath(plateFile, assetDir) : null;
  const isVideo = assetPath ? VIDEO_EXT_RE.test(assetPath) : false;
  const safeStartFrom = Number.isFinite(videoStartFrom)
    ? Math.max(0, Math.round(videoStartFrom))
    : 0;
  const safeEndAt =
    videoEndAt !== undefined && Number.isFinite(videoEndAt)
      ? Math.round(videoEndAt)
      : undefined;
  const effectiveEndAt =
    safeEndAt !== undefined && safeEndAt > safeStartFrom
      ? safeEndAt
      : undefined;

  const mediaStyle: React.CSSProperties = {
    width: '100%',
    height: '100%',
    objectFit,
    transform: scale === 1 ? undefined : `scale(${scale})`,
  };

  return (
    <AbsoluteFill style={{overflow: 'hidden', ...style}}>
      {assetPath ? (
        isVideo ? (
          <OffthreadVideo
            src={staticFile(assetPath)}
            muted
            transparent={transparent}
            {...(safeStartFrom > 0 ? {startFrom: safeStartFrom} : {})}
            {...(effectiveEndAt !== undefined ? {endAt: effectiveEndAt} : {})}
            playbackRate={playbackRate}
            style={mediaStyle}
          />
        ) : (
          <Img src={staticFile(assetPath)} style={mediaStyle} />
        )
      ) : null}
      {overlayStyle ? <AbsoluteFill style={overlayStyle} /> : null}
    </AbsoluteFill>
  );
};
