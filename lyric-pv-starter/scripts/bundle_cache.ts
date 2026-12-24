import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {retire} from './project_job';
import {tryLock} from './env_probe.mjs';
import {collectInputs} from './inputs';

// 仅将完整目录发布给读者。不同快照并行，命中同一快照的进程等待正在打包的作者。
export async function ensureRemotionBundle(root = process.cwd(), inputs = collectInputs(root)) {
  const parent = path.join(root, '_work/renders/.cache/bundle');
  fs.mkdirSync(parent, {recursive: true});
  const out = path.join(parent, inputs.bundleKey);
  for (const e of fs.readdirSync(parent, {withFileTypes: true})) {
    if (e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name) && e.name !== inputs.bundleKey)
      retire(path.join(parent, e.name));
  }
  const ready = () => fs.existsSync(path.join(out, 'index.html'));
  while (!ready()) {
    const unlock = tryLock(out + '.lock');
    if (!unlock) { await delay(180); continue; }
    const stage = path.join(parent, `.build-${process.pid}`);
    try {
      if (ready()) break;
      fs.rmSync(stage, {recursive: true, force: true});
      const {bundle} = await import('@remotion/bundler');
      // 避免同大小、同时间的源码替换沿用旧编译模块。依赖包缓存和分段缓存照常使用。
      await bundle({
        entryPoint: path.join(root, 'src/index.ts'), outDir: stage,
        webpackOverride: config => ({
          ...config,
          snapshot: {
            ...config.snapshot,
            module: {hash: true, timestamp: false},
            resolve: {hash: true, timestamp: false},
          },
        }),
      });
      if (!fs.existsSync(path.join(stage, 'index.html')) || collectInputs(root).bundleKey !== inputs.bundleKey)
        throw new Error('打包未完成或输入在打包时发生变化，请在文件写入完成后重试。');
      if (fs.existsSync(out)) fs.rmSync(out, {recursive: true, force: true});
      fs.renameSync(stage, out);
      console.log('[Bundle Ready]', inputs.bundleKey.slice(0, 10));
      return out;
    } finally {
      unlock();
      fs.rmSync(stage, {recursive: true, force: true});
    }
  }
  console.log('[Bundle Cache Hit]', inputs.bundleKey.slice(0, 10));
  return out;
}
