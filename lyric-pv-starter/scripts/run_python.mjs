#!/usr/bin/env node
/**
 * 跨平台 Python 解释器与便携模型缓存自动路由脚本 (v3.2.1)
 * 1. 优先探测项目本地 .venv / venv 与上级共享 ../_shared_pv_venv 虚拟环境；
 * 2. 若检测到上级存在可选便携模型缓存池 ../_shared_pv_cache/models/（适合随移动硬盘离线迁移），
 *    自动注入 TORCH_HOME 与 PV_WHISPER_CACHE_DIR；若未创建该目录，默认 100% 继续复用系统 ~/.cache 既有模型；
 * 3. 通过 env_probe.mjs 共享定位，自动将 node_modules/@remotion/compositor-* 内置 FFmpeg 目录后置追加至 PATH 兜底。
 */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {findBundledFfmpegDirs} from './env_probe.mjs';

const root = process.cwd();
const parentDir = path.resolve(root, '..');
const sharedVenv = path.join(parentDir, '_shared_pv_venv');
const portableModelsRoot = path.join(parentDir, '_shared_pv_cache', 'models');

const localCandidates = [
  process.env.PYTHON_BIN,
  path.join(root, '.venv', 'Scripts', 'python.exe'),
  path.join(root, 'venv', 'Scripts', 'python.exe'),
  path.join(sharedVenv, 'Scripts', 'python.exe'),
  path.join(root, '.venv', 'bin', 'python'),
  path.join(root, 'venv', 'bin', 'python'),
  path.join(sharedVenv, 'bin', 'python'),
].filter(Boolean);

const globalCandidates =
  process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];

function isWorkingPython(bin) {
  try {
    const probe = spawnSync(bin, ['--version'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

let chosen = localCandidates.find((p) => fs.existsSync(p) && isWorkingPython(p));
if (!chosen) {
  chosen = globalCandidates.find((bin) => isWorkingPython(bin));
}

if (!chosen) {
  console.error(
    '[Python Router] 未找到可用的 Python 解释器。请先创建 ../_shared_pv_venv 或安装 Python 3.10+。'
  );
  process.exit(1);
}

const env = {
  ...process.env,
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
};

if (fs.existsSync(portableModelsRoot)) {
  const torchHome = path.join(portableModelsRoot, 'torch');
  const whisperDir = path.join(portableModelsRoot, 'whisper');
  fs.mkdirSync(torchHome, {recursive: true});
  fs.mkdirSync(whisperDir, {recursive: true});
  if (!env.TORCH_HOME) env.TORCH_HOME = torchHome;
  if (!env.PV_WHISPER_CACHE_DIR) env.PV_WHISPER_CACHE_DIR = whisperDir;
}

const ffmpegDirs = findBundledFfmpegDirs(root);
if (ffmpegDirs.length > 0) {
  const pathKey =
    Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [env[pathKey], ...ffmpegDirs]
    .filter(Boolean)
    .join(path.delimiter);
}

const args = process.argv.slice(2);
const res = spawnSync(chosen, args, {stdio: 'inherit', env});
process.exit(res.status ?? 1);
