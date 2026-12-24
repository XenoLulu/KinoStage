// 已有切片的拼接、合流与验收只需 FFmpeg 和 FFprobe。
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {STAGE_FPS, STAGE_HEIGHT, STAGE_WIDTH} from '../src/config/stage.constants';
import {resolveFfmpegBinary} from './env_probe.mjs';

export interface MediaVerifyOptions {
  filePath: string;
  expectedFrames?: number;
  expectAudio?: boolean;
  ffmpeg?: string;
  output?: {fps: number; width: number; height: number; audioSeconds: number};
  projectRoot?: string;
}

export interface MediaVerifyResult {
  ok: boolean;
  actualFrames: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  errors: string[];
}

// 全部 H.264 切片与成片共用包计数。只有最终交付还需核对画幅、节奏和母带区间。
export function verifyMediaContainer(options: MediaVerifyOptions): MediaVerifyResult {
  const {filePath, expectedFrames, expectAudio, output} = options;
  const errors: string[] = [];
  let actualFrames: number | null = null;
  let hasVideo = false, hasAudio = false;
  try {
    if (fs.statSync(filePath).size < 256) throw new Error('空文件或封装不完整。');
    const ffmpeg = options.ffmpeg ?? resolveFfmpegBinary(options.projectRoot);
    const probe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const scan = spawnSync(probe, [
      '-v', 'error', '-count_packets', '-of', 'json', '-show_entries',
      'stream=codec_type,nb_read_packets,r_frame_rate,duration,start_time,width,height,sample_rate', filePath,
    ], {encoding: 'utf-8', windowsHide: true});
    if (scan.error || scan.status !== 0 || scan.stderr.trim())
      throw scan.error ?? new Error(scan.stderr || 'FFprobe 无法读取视频。');
    const streams: Array<Record<string, string | number>> = JSON.parse(scan.stdout).streams;
    const videos = streams.filter(s => s.codec_type === 'video');
    const audios = streams.filter(s => s.codec_type === 'audio');
    hasVideo = videos.length === 1;
    hasAudio = audios.length === 1 && Number(audios[0].nb_read_packets) > 0;
    if (!hasVideo || (expectAudio && !hasAudio)) throw new Error('视频或音轨缺失或重复。');
    const [v] = videos, [a] = audios;
    actualFrames = Number(v.nb_read_packets);
    if (!(actualFrames > 0) || (expectedFrames !== undefined && actualFrames !== expectedFrames))
      errors.push(`[帧数失配] 实际 ${actualFrames}，期望 ${expectedFrames}。`);
    if (output) {
      const {fps, width, height, audioSeconds} = output;
      const [n, d] = String(v.r_frame_rate).split('/').map(Number);
      if (n/d !== fps || v.width !== width || v.height !== height ||
          !(Math.abs(Number(v.start_time)) < 1/fps && Math.abs(Number(v.duration) - actualFrames/fps) < 1/fps))
        errors.push(`视频起止时间或规格不符，应为 ${width}×${height} @ ${fps}fps。`);
      // 允许母带末帧向上取整及一个 AAC 音频包的编码误差。
      const rate = Number(a.sample_rate);
      if (!(rate > 0 && Number(a.duration) > 0 && Math.abs(Number(a.start_time)) <= 1024/rate &&
          Math.abs(Number(a.duration) - audioSeconds) <= 1/60 + 1024/rate))
        errors.push(`音轨时长或起点不符，实际 ${a.duration}s，期望约 ${audioSeconds.toFixed(4)}s。`);
    }
  } catch (err) { errors.push(`[容器校验] ${filePath} ${String(err)}`); }
  return {ok: !errors.length, actualFrames, hasVideo, hasAudio, errors};
}

function withSlices<T>(slices: string[], dir: string, run: (args: string[]) => T): T {
  const list = path.join(dir, `.concat_${crypto.randomUUID()}.txt`);
  const lines = slices.map(p => {
    const file = path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
    return `file '${file}'\n`;
  });
  try {
    fs.writeFileSync(list, lines.join(''));
    return run(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list]);
  } finally { fs.rmSync(list, {force: true}); }
}

export function concatVideoSlicesLossless(
  slicePaths: string[], workDir: string, output: string, projectRoot = process.cwd()
) {
  withSlices(slicePaths, workDir, args => {
    const result = spawnSync(resolveFfmpegBinary(projectRoot), [...args, '-c:v', 'copy', output],
      {stdio: 'inherit', windowsHide: true});
    if (result.status !== 0) throw result.error ?? new Error('拼接失败，退出码 ' + result.status);
  });
}

type Delivery = {
  audioFrames: number;  // 母带时间轴，60 fps
  frames: number;
  fps: number;
  scale: number;
};

/** 先产出同目录的临时片，通过验证才替换已有文件。 */
export function publishVideo(
  ffmpeg: string, args: string[], output: string, spec: Delivery
) {
  const draft = path.join(path.dirname(output), '.' + crypto.randomUUID() + '.draft.mp4');
  try {
    const res = spawnSync(ffmpeg, ['-xerror', ...args, draft], {stdio: 'inherit', windowsHide: true});
    if (res.status !== 0) throw res.error ?? new Error('合流失败，退出码 ' + res.status);
    const even = (v: number) => Math.max(2, Math.round(v * spec.scale / 2) * 2);
    const check = verifyMediaContainer({
      ffmpeg, filePath: draft, expectedFrames: spec.frames, expectAudio: true,
      output: {fps: spec.fps, width: even(STAGE_WIDTH), height: even(STAGE_HEIGHT),
        audioSeconds: spec.audioFrames / STAGE_FPS},
    });
    if (!check.ok) throw new Error(check.errors.join('\n'));
    fs.renameSync(draft, output);
    return check;
  } finally {
    fs.rmSync(draft, {force: true});
  }
}

// 复制视频流并加入指定母带区间。切片尾帧由帧数决定，不能按较短的音轨截断。
export function muxSlicesWithMasterAudio(
  slicePaths: string[],
  workDir: string,
  masterWavPath: string,
  outputLocation: string,
  spec: Delivery,
  audioOffsetSec = 0,
  audioDurationSec?: number,
  audioBitrate = '320k',
  projectRoot = process.cwd()
) {
  const ffmpegBin = resolveFfmpegBinary(projectRoot);
  return withSlices(slicePaths, workDir, input => {
    const audioArgs: string[] = [];
    if (audioOffsetSec > 0) audioArgs.push('-ss', audioOffsetSec.toFixed(9));
    if (audioDurationSec !== undefined && audioDurationSec > 0) {
      audioArgs.push('-t', audioDurationSec.toFixed(9));
    }
    audioArgs.push('-i', masterWavPath);

    return publishVideo(ffmpegBin, [
      ...input, ...audioArgs,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', audioBitrate,
      '-movflags', '+faststart',
    ], outputLocation, spec);
  });
}
