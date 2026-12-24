import React from 'react';
import {AbsoluteFill} from 'remotion';
import type {SceneProps} from '../../config/sections.manifest';
import {THEME_TOKENS} from '../../config/theme.tokens';
import {useSceneTime} from '../../data/ledger.hooks';

/**
 * 01-intro 纯白板占位段落（约定各段 src/scenes/<id>/index.tsx 统一提供 default 导出）
 */
const Scene01Intro: React.FC<SceneProps> = () => {
  useSceneTime();
  return <AbsoluteFill style={{backgroundColor: THEME_TOKENS.colors.background}} />;
};

export {Scene01Intro};
export default Scene01Intro;
