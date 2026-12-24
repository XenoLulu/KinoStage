import React, {Suspense, useEffect, useState} from 'react';
import {ThreeCanvas} from '@remotion/three';
import {continueRender, delayRender, useVideoConfig} from 'remotion';

type RemotionThreeCanvasProps = React.ComponentProps<typeof ThreeCanvas>;

export type ThreeStageProps = {
  fov?: number;
  cameraPosition?: [number, number, number];
  near?: number;
  far?: number;
  orthographic?: RemotionThreeCanvasProps['orthographic'];
  shadows?: RemotionThreeCanvasProps['shadows'];
  gl?: RemotionThreeCanvasProps['gl'];
  /** 默认 false（暗房零预设灯光，由场景自行布光；白模调试可显式置 true） */
  defaultNeutralLights?: boolean;
  style?: React.CSSProperties;
  children: React.ReactNode;
};

export const ThreeSuspenseBlocker: React.FC = () => {
  const [handle] = useState(() =>
    delayRender('Waiting for 3D GLB/Texture Suspense assets')
  );

  useEffect(() => {
    return () => {
      continueRender(handle);
    };
  }, [handle]);

  return null;
};

export const ThreeStage: React.FC<ThreeStageProps> = ({
  fov = 45,
  cameraPosition = [0, 0, 5],
  near = 0.1,
  far = 2000,
  orthographic,
  shadows,
  gl,
  defaultNeutralLights = false,
  style,
  children,
}) => {
  const {width, height} = useVideoConfig();
  const camera = orthographic
    ? {position: cameraPosition, near, far}
    : {fov, position: cameraPosition, near, far};

  return (
    <ThreeCanvas
      width={width}
      height={height}
      orthographic={orthographic}
      shadows={shadows}
      gl={gl}
      camera={camera}
      style={{position: 'absolute', inset: 0, pointerEvents: 'none', ...style}}
    >
      {defaultNeutralLights ? (
        <>
          <ambientLight intensity={0.7} />
          <directionalLight position={[5, 8, 6]} intensity={1.2} />
        </>
      ) : null}
      <Suspense fallback={<ThreeSuspenseBlocker />}>{children}</Suspense>
    </ThreeCanvas>
  );
};
