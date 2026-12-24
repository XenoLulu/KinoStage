/**
 * scripts/env_probe.mjs — 纯 Node 零外部依赖共享基础设施层 (v3.2.1)
 *
 * 严格约束：
 * 1. 仅使用 Node 内置模块，可在 node_modules 安装前由 bootstrap.mjs / run_python.mjs 直接导入；
 * 2. 100% 纯同步导出（严禁顶层 await，严禁建立同名 .mts），确保 node / tsx / tsc --noEmit 三端全通；
 * 3. 收口全仓硬件探测、FFmpeg 定位、文件内容摘要与 _work/.ledger.lock 并发 PID 锁。
 */
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_WALK_IGNORE = new Set([
  '.gitkeep',
  '.DS_Store',
  'Thumbs.db',
  'node_modules',
]);

export function parseCliArg(flag, argv = process.argv) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function parsePositiveInt(raw) {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

export function probeAvailableMemoryGB() {
  if (process.platform === 'linux') {
    try {
      const m = fs
        .readFileSync('/proc/meminfo', 'utf-8')
        .match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) {
        const kb = Number.parseInt(m[1], 10);
        if (Number.isFinite(kb) && kb > 0) {
          return Number((kb / 1024 ** 2).toFixed(2));
        }
      }
    } catch {
      // 回退 os.freemem
    }
  } else if (process.platform === 'darwin') {
    try {
      const res = spawnSync('vm_stat', [], {encoding: 'utf-8', timeout: 1500});
      if (res.status === 0 && res.stdout) {
        const pm = res.stdout.match(/page size of (\d+) bytes/i);
        const ps = pm ? Number.parseInt(pm[1], 10) : 4096;
        const rd = (k) => {
          const m = res.stdout.match(new RegExp(`^${k}:\\s+(\\d+)\\.`, 'mi'));
          return m ? Number.parseInt(m[1], 10) : 0;
        };
        const pages =
          rd('Pages free') +
          rd('Pages inactive') +
          rd('Pages speculative') +
          rd('Pages purgeable');
        if (pages > 0) {
          return Number(((pages * ps) / 1024 ** 3).toFixed(2));
        }
      }
    } catch {
      // 回退 os.freemem
    }
  }
  return Number((os.freemem() / 1024 ** 3).toFixed(2));
}

export function probeFreeDiskGB(projectRoot = process.cwd()) {
  try {
    const st = fs.statfsSync(projectRoot);
    return Number(((st.bavail * st.bsize) / 1024 ** 3).toFixed(2));
  } catch {
    return 99.0;
  }
}

export function probeNvidiaVram() {
  try {
    const res = spawnSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.free', '--format=csv,noheader,nounits'],
      {encoding: 'utf-8', timeout: 1500, windowsHide: true}
    );
    if (res.status === 0 && res.stdout) {
      const line = res.stdout.trim().split(/\r?\n/)[0];
      if (line) {
        const parts = line.split(',').map((s) => s.trim());
        const mb = Number.parseFloat(parts[1] ?? '');
        if (Number.isFinite(mb) && mb >= 0) {
          return {
            gpuName: parts[0] || null,
            freeVramGB: Number((mb / 1024).toFixed(2)),
          };
        }
      }
    }
  } catch {
    // 无 NVIDIA 显卡或未装驱动
  }
  return {freeVramGB: null, gpuName: null};
}

export function probeSystemEnvironment(projectRoot = process.cwd()) {
  const cpuThreads = Math.max(2, os.cpus().length);
  const totalMemGB = Number((os.totalmem() / 1024 ** 3).toFixed(2));
  const availMemGB = probeAvailableMemoryGB();
  const freeDiskGB = probeFreeDiskGB(projectRoot);
  const {freeVramGB, gpuName} = probeNvidiaVram();

  let tier = 'OK';
  let advice = '磁盘与可用内存充裕，适合全速本地渲染。';
  if (freeDiskGB < 6 || availMemGB < 3.5) {
    tier = 'CRITICAL';
    advice = `资源偏紧 (磁盘=${freeDiskGB}GB, 可用RAM=${availMemGB}GB)：已自动降低渲染并发，重度 4K 建议清理空间或借力云端 GPU。`;
  } else if (freeDiskGB < 15 || availMemGB < 6) {
    tier = 'WARN';
    advice = `中等承载力 (磁盘=${freeDiskGB}GB, 可用RAM=${availMemGB}GB)：1080p 与 4K-lite 无碍，4K-lossless 需留意磁盘余量。`;
  }

  return {
    platform: process.platform,
    cpuThreads,
    freeDiskGB,
    totalMemGB,
    availMemGB,
    freeVramGB,
    gpuName,
    tier,
    advice,
  };
}

export function findBundledFfmpegDirs(projectRoot = process.cwd()) {
  const remotionScope = path.join(projectRoot, 'node_modules', '@remotion');
  if (!fs.existsSync(remotionScope)) return [];
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  try {
    return fs
      .readdirSync(remotionScope, {withFileTypes: true})
      .filter((d) => d.isDirectory() && d.name.startsWith('compositor-'))
      .map((d) => path.join(remotionScope, d.name))
      .filter((dir) => fs.existsSync(path.join(dir, exeName)));
  } catch {
    return [];
  }
}

export function resolveFfmpegBinary(projectRoot = process.cwd(), options = {}) {
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const bundledDirs = findBundledFfmpegDirs(projectRoot);
  if (bundledDirs.length > 0) {
    return path.join(bundledDirs[0], exeName);
  }
  if (options?.verifyGlobal) {
    try {
      const probe = spawnSync('ffmpeg', ['-version'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2000,
      });
      return probe.status === 0 ? 'ffmpeg' : null;
    } catch {
      return null;
    }
  }
  return exeName;
}

export function walkFilesSorted(dir, extraIgnore) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, {withFileTypes: true})) {
      if (DEFAULT_WALK_IGNORE.has(ent.name) || extraIgnore?.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

// 只在一次命令内共享读过的内容摘要。跨命令不相信时间戳和局部采样。
const hashes = new Map();
export function fileSha256(file) {
  const stat = () => {
    const f = fs.statSync(file, {bigint: true});
    return `${f.ino}:${f.size}:${f.ctimeNs}:${f.mtimeNs}`;
  };
  const key = stat();
  const prior = hashes.get(file);
  if (prior?.key === key) return prior.sha;
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, Math.min(fs.fstatSync(fd).size, 512 * 1024)));
    for (let n; (n = fs.readSync(fd, buf)) > 0;) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  if (stat() !== key) throw new Error(`读取期间文件发生变更，请重试 ${file}`);
  const sha = h.digest('hex');
  hashes.set(file, {key, sha});
  return sha;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
  }
}

// PID 锁兼容旧数字格式。刚创建、尚未写完的锁视为忙。
function busy(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    let pid;
    try {
      const v = JSON.parse(raw);
      pid = typeof v === 'number' ? v : v?.pid;
    } catch { /* 写入未完成 */ }
    if (Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid)
      : Date.now() - fs.statSync(file).mtimeMs < 30000) return true;
    const guard = file.endsWith('.ledger.lock') ? path.join(path.dirname(file), '.ledger-reaping.lock') : file + '.reap';
    try { fs.writeFileSync(guard, JSON.stringify({pid: process.pid}), {flag: 'wx'}); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // 进程在清理期间崩溃后，下一次尝试才重取清理权。
      if (Date.now() - fs.statSync(guard).mtimeMs > 30000) {
        const owner = Number(JSON.parse(fs.readFileSync(guard, 'utf8') || '{}').pid);
        if (!isProcessAlive(owner)) fs.rmSync(guard, {force: true});
      }
      return true;
    }
    try {
      if (fs.readFileSync(file, 'utf8') !== raw) return true;
      fs.unlinkSync(file);
      return false;
    } finally { fs.rmSync(guard, {force: true}); }
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

export function checkLedgerLock(root = process.cwd()) {
  if (busy(path.join(root, '_work', '.ledger.lock'))) throw new Error('[Ledger Lock] 音频账本正在生成，请在完成后重试。');
}

// 独占创建。返回 null 表示已有活跃持有者，释放时只认本次凭据。
const activeLocks = new Set();
process.once('exit', () => { for (const release of activeLocks) release(); });
export function tryLock(file) {
  const token = JSON.stringify({pid: process.pid, token: crypto.randomUUID()});
  if (busy(file)) return null;
  try { fs.writeFileSync(file, token, {flag: 'wx'}); }
  catch (e) { if (e.code === 'EEXIST') return null; throw e; }
  const release = () => {
    if (!activeLocks.delete(release)) return;
    try { if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file); }
    catch (e) { if (e.code !== 'ENOENT') console.warn('[Lock]', e.message); }
  };
  activeLocks.add(release);
  return release;
}

export function enterProject(root, exclusive = false) {
  const work = path.join(root, '_work');
  fs.mkdirSync(work, {recursive: true});
  const maintenance = path.join(work, '.maintenance.lock');
  const readers = () => fs.readdirSync(work).filter(f => /^\.render-.*\.lock$/.test(f))
    .some(f => busy(path.join(work, f)));
  const file = exclusive ? maintenance : path.join(work, `.render-${process.pid}-${crypto.randomUUID()}.lock`);
  const release = tryLock(file);
  if (!release) throw new Error('[Project Lock] 项目正在维护，请稍后重试。');
  try {
    checkLedgerLock(root);
    if (exclusive ? readers() : busy(maintenance))
      throw new Error('[Project Lock] 当前有任务使用项目文件，暂不能进行互斥操作。');
    return release;
  } catch (err) { release(); throw err; }
}
