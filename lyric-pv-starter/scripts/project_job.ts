import fs from 'node:fs';
import path from 'node:path';
import {enterProject, parseCliArg, tryLock} from './env_probe.mjs';

// CLI 入口的第一个导入。先占位，随后才允许载入可被 Python 重写的 JSON。
const cli = /^(render_master|inspect_scene|preflight)\.(ts|js)$/.test(path.basename(process.argv[1] ?? ''));
const release = cli ? enterProject(process.cwd(), parseCliArg('--mode') === 'clean') : undefined;

export function afterRender(action: () => void) {
  release?.();
  let done;
  try { done = enterProject(process.cwd(), true); }
  catch (err) { console.warn('[Cache] 保留仍在使用的缓存', String(err)); return; }
  try { action(); } finally { done(); }
}

// 同名输出只允许一个作者。不同段、不同档位和独立审片均可并行。
export function reserveOutput(file: string) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  if (!tryLock(file + '.lock')) throw new Error(`输出文件正在生成，请稍后重试或改用其他标签 ${file}`);
}


// 只在成功输出后尝试一次独占清理。还有读者则推迟到下次，不阻塞渲染。
const cleanups: Array<() => void> = [];
export function deferCleanup(action: () => void) { cleanups.push(action); }
export function retire(file: string) {
  deferCleanup(() => fs.rmSync(file, {recursive: true, force: true}));
}
export function finishJob() {
  if (!cleanups.length || process.argv.includes('--keep-cache')) return;
  afterRender(() => {
    for (const action of cleanups) {
      try { action(); }
      catch (err) { console.warn('[Cache] 暂未清理', String(err)); }
    }
  });
}
