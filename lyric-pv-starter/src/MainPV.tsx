import React from 'react';
import {Sequence} from 'remotion';
import {SECTIONS_MANIFEST} from './config/sections.manifest';
import {StageSectionProvider, StageShell} from './core/stage/StageShell';
import {resolveSceneComponent} from './scenes/registry';

export type MainPVProps = {
  withMasterAudio?: boolean;
};

export const MainPV: React.FC<MainPVProps> = ({withMasterAudio = false}) => {
  return (
    <StageShell withMasterAudio={withMasterAudio}>
      {SECTIONS_MANIFEST.map((sec) => {
        const SceneComponent = resolveSceneComponent(sec.id);
        const safeDuration = Math.max(1, sec.durationInFrames);
        return (
          <Sequence
            key={sec.id}
            name={`${sec.id} (${sec.label})`}
            from={sec.startFrame}
            durationInFrames={safeDuration}
          >
            <StageSectionProvider
              sectionId={sec.id}
              sectionStartFrame={sec.startFrame}
              sectionDurationInFrames={safeDuration}
            >
              <SceneComponent
                sectionStartFrame={sec.startFrame}
                sectionDurationInFrames={safeDuration}
              />
            </StageSectionProvider>
          </Sequence>
        );
      })}
    </StageShell>
  );
};
