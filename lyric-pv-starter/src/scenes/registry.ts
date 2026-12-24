import React from 'react';
import {AbsoluteFill} from 'remotion';
import type {SceneProps} from '../config/sections.manifest';
import Scene01Intro from './01-intro';

export type {SceneProps};

/**
 * 全曲段落组件注册表（各段落约定 default 导出，新建段落后在此登记即可生效）
 */
export const SCENE_REGISTRY: Record<string, React.FC<SceneProps>> = {
  '01-intro': Scene01Intro,
};

export function resolveSceneComponent(sceneId: string): React.FC<SceneProps> {
  const Found = SCENE_REGISTRY[sceneId];
  if (Found) return Found;

  const UnregisteredFallback: React.FC<SceneProps> = () =>
    React.createElement(
      AbsoluteFill,
      {
        style: {
          backgroundColor: '#111111',
          color: '#FFFFFF',
          justifyContent: 'center',
          alignItems: 'center',
          fontFamily: 'ui-monospace, monospace',
          fontSize: 32,
        },
      },
      `[待注册段落: ${sceneId} — 请在 src/scenes/registry.ts 中登记]`
    );
  return UnregisteredFallback;
}
