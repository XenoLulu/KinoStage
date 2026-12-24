import React, {useMemo} from 'react';
import {useGLTF} from '@react-three/drei';
import {staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import * as THREE from 'three';
import {clone as cloneSkeleton} from 'three/examples/jsm/utils/SkeletonUtils.js';

export type GlbActorProps = {
  /** 模型文件名或相对 public/assets/ 的路径（纯文件名默认映射至 public/assets/models/<modelFile>，含 '/' 则直连 public/assets/<modelFile>） */
  modelFile: string;
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: number | [number, number, number];
  materialOverride?: THREE.Material;
  /** 可选：播放 GLB 内置骨骼/关键帧动画片段索引（严格按 frame / fps 确定性寻帧，严禁使用实时 Clock） */
  clipIndex?: number;
  animationSpeed?: number;
  loopAnimation?: boolean;
};

function resolveModelAssetPath(modelFile: string): string {
  const clean = modelFile.replace(/^\/+/, '');
  return modelFile.includes('/') ? `assets/${clean}` : `assets/models/${clean}`;
}

export const GlbActor: React.FC<GlbActorProps> = ({
  modelFile,
  position = [0, 0, 0],
  rotation = [0, 0, 0],
  scale = 1,
  materialOverride,
  clipIndex,
  animationSpeed = 1,
  loopAnimation = true,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const gltf = useGLTF(staticFile(resolveModelAssetPath(modelFile)));

  const clonedScene = useMemo(() => {
    const clone = cloneSkeleton(gltf.scene);
    if (materialOverride) {
      clone.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).material = materialOverride;
        }
      });
    }
    return clone;
  }, [gltf.scene, materialOverride]);

  const mixerBundle = useMemo(() => {
    if (
      clipIndex === undefined ||
      !gltf.animations ||
      !gltf.animations[clipIndex]
    ) {
      return null;
    }
    const clip = gltf.animations[clipIndex];
    const mixer = new THREE.AnimationMixer(clonedScene);
    const action = mixer.clipAction(clip);
    if (loopAnimation) {
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.clampWhenFinished = false;
    } else {
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
    }
    action.play();
    return {mixer, duration: Math.max(1e-4, clip.duration)};
  }, [clipIndex, clonedScene, gltf.animations, loopAnimation]);

  if (mixerBundle) {
    const rawTime = Math.max(0, (frame / fps) * animationSpeed);
    const targetTime = loopAnimation
      ? rawTime % mixerBundle.duration
      : Math.min(rawTime, Math.max(0, mixerBundle.duration - 1e-4));
    mixerBundle.mixer.setTime(targetTime);
    clonedScene.updateMatrixWorld(true);
  }

  return (
    <primitive
      object={clonedScene}
      position={position}
      rotation={rotation}
      scale={scale}
    />
  );
};
