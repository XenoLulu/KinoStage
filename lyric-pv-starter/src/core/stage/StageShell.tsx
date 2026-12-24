import React, {createContext, useContext, useMemo} from 'react';
import {
  AbsoluteFill,
  Audio,
  Sequence,
  staticFile,
  useCurrentFrame,
} from 'remotion';
import {THEME_TOKENS} from '../../config/theme.tokens';
import {PostFXRack} from '../postfx/PostFXRack';
import {FontGate} from '../typography/FontGate';

export interface StageTimeContextValue {
  /** 段首捕获的时钟，子序列、循环和定格只修改 Remotion 的局部时间。 */
  sectionFrame?: number;
  sectionId: string | null;
  sectionStartFrame: number;
  sectionDurationInFrames: number;
}

const DEFAULT_STAGE_TIME: StageTimeContextValue = {
  sectionId: null,
  sectionStartFrame: 0,
  sectionDurationInFrames: 0,
};

const StageTimeContext = createContext<StageTimeContextValue>(DEFAULT_STAGE_TIME);

export function useStageTimeContext(): StageTimeContextValue {
  return useContext(StageTimeContext);
}

export interface StageSectionProviderProps {
  sectionId?: string | null;
  sectionStartFrame: number;
  sectionDurationInFrames: number;
  children: React.ReactNode;
}

export const StageSectionProvider: React.FC<StageSectionProviderProps> = ({
  sectionId = null,
  sectionStartFrame,
  sectionDurationInFrames,
  children,
}) => {
  const sectionFrame = useCurrentFrame();
  const value = useMemo<StageTimeContextValue>(
    () => ({
      sectionId,
      sectionFrame,
      sectionStartFrame: Math.max(0, Math.round(sectionStartFrame)),
      sectionDurationInFrames: Math.max(0, Math.round(sectionDurationInFrames)),
    }),
    [sectionId, sectionStartFrame, sectionDurationInFrames, sectionFrame]
  );

  return (
    <StageTimeContext.Provider value={value}>
      {children}
    </StageTimeContext.Provider>
  );
};

export interface StageShellProps {
  sectionId?: string | null;
  sectionStartFrame?: number;
  sectionDurationInFrames?: number;
  withMasterAudio?: boolean;
  /** 单段独立预览时裁切母带播放区间；全曲 MainPV 保持 false 整轨直放 */
  sliceAudioToSection?: boolean;
  qaBadge?: string;
  /** 可选：按当前局部帧（localFrame）动态映射的抽检角标，供温页连抽复用单页 */
  qaBadges?: Record<number | string, string>;
  /** 可选：禁用全局 PostFXRack（供 AnimaticFull 灰模等纯校时视图关闭后期叠层，默认 false） */
  disablePostFX?: boolean;
  children: React.ReactNode;
}

/**
 * 全仓唯一物理同源舞台壳（MainPV 全曲成片 / 单段缓存切片 / render:scene 单段快审 / 九宫格抽检 100% 共用）
 * 统一托管：本地字体门禁 FontGate、全局底色、唯一母带声源、StageTimeContext 坐标注入、以及全局帧对齐的 PostFXRack。
 */
export const StageShell: React.FC<StageShellProps> = ({
  sectionId = null,
  sectionStartFrame = 0,
  sectionDurationInFrames = 0,
  withMasterAudio = false,
  sliceAudioToSection = false,
  qaBadge,
  qaBadges,
  disablePostFX = false,
  children,
}) => {
  const localFrame = useCurrentFrame();
  const safeStart = Math.max(0, Math.round(sectionStartFrame));
  const safeDuration = Math.max(1, Math.round(sectionDurationInFrames || 1));
  const activeQaBadge =
    qaBadges?.[localFrame] ?? qaBadges?.[String(localFrame)] ?? qaBadge;

  const postFxNode = disablePostFX ? null : safeStart > 0 ? (
    <Sequence
      name="GlobalTime-PostFX"
      from={-safeStart}
      durationInFrames={safeStart + safeDuration}
      layout="none"
    >
      <PostFXRack />
    </Sequence>
  ) : (
    <PostFXRack />
  );

  return (
    <FontGate>
      <AbsoluteFill style={{backgroundColor: THEME_TOKENS.colors.background}}>
        {withMasterAudio ? (
          sliceAudioToSection ? (
            <Audio
              src={staticFile('audio/master.wav')}
              startFrom={safeStart}
              endAt={safeStart + safeDuration}
            />
          ) : (
            <Audio src={staticFile('audio/master.wav')} />
          )
        ) : null}

        <StageSectionProvider
          sectionId={sectionId}
          sectionStartFrame={safeStart}
          sectionDurationInFrames={sectionDurationInFrames}
        >
          {children}
          {postFxNode}
        </StageSectionProvider>

        {activeQaBadge ? (
          <div
            style={{
              position: 'absolute',
              left: 24,
              top: 20,
              padding: '6px 14px',
              borderRadius: 6,
              backgroundColor: 'rgba(0, 0, 0, 0.78)',
              border: '1px solid rgba(255, 255, 255, 0.35)',
              color: '#FFFFFF',
              fontFamily: 'ui-monospace, monospace',
              fontSize: 22,
              fontWeight: 600,
              letterSpacing: '0.04em',
              pointerEvents: 'none',
            }}
          >
            {activeQaBadge}
          </div>
        ) : null}
      </AbsoluteFill>
    </FontGate>
  );
};
