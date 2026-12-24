import React from 'react';
import {Composition, Folder, getStaticFiles} from 'remotion';
import {SECTIONS_MANIFEST, type SceneProps} from './config/sections.manifest';
import {STAGE_FPS, STAGE_HEIGHT, STAGE_WIDTH} from './config/stage.constants';
import {StageShell} from './core/stage/StageShell';
import {timelineGrid} from './data/ledger.hooks';
import {MainPV} from './MainPV';
import {AnimaticFull} from './scenes/00-animatic/AnimaticFull';
import {SCENE_REGISTRY, resolveSceneComponent} from './scenes/registry';

export type IsolatedSceneHarnessProps = SceneProps & {
  sceneId: string;
  withMasterAudio?: boolean;
  __qaBadge?: string;
  __qaBadges?: Record<number | string, string>;
};

const IsolatedSceneHarness: React.FC<IsolatedSceneHarnessProps> = ({
  sceneId,
  sectionStartFrame,
  sectionDurationInFrames,
  withMasterAudio = false,
  __qaBadge,
  __qaBadges,
}) => {
  const SceneComponent = resolveSceneComponent(sceneId);
  const safeStart = Math.max(0, Math.round(sectionStartFrame));
  const safeDuration = Math.max(1, Math.round(sectionDurationInFrames));

  return (
    <StageShell
      sectionId={sceneId}
      sectionStartFrame={safeStart}
      sectionDurationInFrames={safeDuration}
      withMasterAudio={withMasterAudio}
      sliceAudioToSection
      qaBadge={__qaBadge}
      qaBadges={__qaBadges}
    >
      <SceneComponent
        sectionStartFrame={safeStart}
        sectionDurationInFrames={safeDuration}
      />
    </StageShell>
  );
};

export const RemotionRoot: React.FC = () => {
  const totalFrames = timelineGrid.totalFrames > 0 ? timelineGrid.totalFrames : 60;
  const hasMasterAudio = getStaticFiles().some(
    (f) => f.name === 'audio/master.wav'
  );

  const isFullPvReady =
    SECTIONS_MANIFEST.length > 0 &&
    SECTIONS_MANIFEST.every(
      (sec) => sec.locked && Boolean(SCENE_REGISTRY[sec.id])
    );

  const fullPvComp = (
    <Composition
      key="Full-PV"
      id="Full-PV"
      component={MainPV}
      durationInFrames={totalFrames}
      fps={STAGE_FPS}
      width={STAGE_WIDTH}
      height={STAGE_HEIGHT}
      defaultProps={{withMasterAudio: hasMasterAudio}}
    />
  );

  const animaticComp = (
    <Composition
      key="Animatic-Full"
      id="Animatic-Full"
      component={AnimaticFull}
      durationInFrames={totalFrames}
      fps={STAGE_FPS}
      width={STAGE_WIDTH}
      height={STAGE_HEIGHT}
      defaultProps={{withMasterAudio: hasMasterAudio, showDebugHud: true}}
    />
  );

  return (
    <>
      {isFullPvReady ? (
        <>
          {fullPvComp}
          {animaticComp}
        </>
      ) : (
        <>
          {animaticComp}
          {fullPvComp}
        </>
      )}

      <Folder name="Scenes">
        {SECTIONS_MANIFEST.map((sec) => (
          <Composition
            key={sec.id}
            id={`Scene-${sec.id}`}
            component={IsolatedSceneHarness}
            durationInFrames={Math.max(1, sec.durationInFrames)}
            fps={STAGE_FPS}
            width={STAGE_WIDTH}
            height={STAGE_HEIGHT}
            defaultProps={{
              sceneId: sec.id,
              sectionStartFrame: sec.startFrame,
              sectionDurationInFrames: Math.max(1, sec.durationInFrames),
              withMasterAudio: hasMasterAudio,
            }}
          />
        ))}
      </Folder>
    </>
  );
};
