#!/usr/bin/env node
/**
 * scripts/bootstrap.mjs — 零依赖一键起步 & 透明开源字体缓存器 (v3.2.1)
 *
 * 用法 1（新歌开局第一条命令，无需已有 node_modules）：
 *   node scripts/bootstrap.mjs [--audio <path/to/song.mp3>]
 *   自动完成：挂载上级共享 ../_shared_pv_node、硬件体检、无损转码 public/audio/master.wav (44.1kHz 立体声 PCM16)
 *   并增量生成轻量监听代理 _work/audio_listen.mp3（96kbps，严禁进成片）。
 *
 * 用法 2（按已选定的精确文件名透明命中或下载缓存开源字体至 ../_shared_pv_cache/fonts/）：
 *   node scripts/bootstrap.mjs font --file <ExactFontFile.otf> [--url <https://...>]
 */
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseCliArg,
  fileSha256,
  enterProject,
  tryLock,
  probeSystemEnvironment,
  resolveFfmpegBinary,
} from './env_probe.mjs';
import {inspectFontBinary} from './font_cmap.mjs';

const ROOT = process.cwd();
const WORKSPACE_PARENT = path.resolve(ROOT, '..');
const SHARED_NODE_ROOT = path.join(WORKSPACE_PARENT, '_shared_pv_node');
const SHARED_FONT_CACHE = path.join(WORKSPACE_PARENT, '_shared_pv_cache', 'fonts');

const AUDIO_EXTS = new Set(['.wav', '.flac', '.mp3', '.m4a', '.ogg', '.aac']);
const LYRIC_EXTS = new Set(['.lrc', '.txt', '.srt']);

function computeDepsFingerprint(pkgJsonPath) {
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
  const payload = JSON.stringify({
    dependencies: pkg.dependencies ?? {},
    devDependencies: pkg.devDependencies ?? {},
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function isNodeModulesHealthy(nmDir) {
  return (
    fs.existsSync(path.join(nmDir, 'remotion', 'package.json')) &&
    fs.existsSync(path.join(nmDir, 'tsx', 'package.json'))
  );
}

function runNpmInstall(targetDir) {
  const res =
    process.platform === 'win32'
      ? spawnSync(
          'cmd.exe',
          ['/d', '/s', '/c', 'npm install --prefer-offline --no-audit --no-fund'],
          {cwd: targetDir, stdio: 'inherit', windowsHide: true}
        )
      : spawnSync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund'], {
          cwd: targetDir,
          stdio: 'inherit',
        });
  if (res.status !== 0) {
    throw new Error(`npm install 在 ${targetDir} 失败 (exit=${res.status ?? 'unknown'})`);
  }
}

function ensureSharedNodeModules() {
  const localPkgPath = path.join(ROOT, 'package.json');
  if (!fs.existsSync(localPkgPath)) {
    throw new Error(`当前目录未找到 package.json: ${ROOT}`);
  }

  const localNm = path.join(ROOT, 'node_modules');
  const sharedNm = path.join(SHARED_NODE_ROOT, 'node_modules');
  const sharedHashFile = path.join(SHARED_NODE_ROOT, '.deps_hash');
  const expectedHash = computeDepsFingerprint(localPkgPath);
  const sharedHash = fs.existsSync(sharedHashFile)
    ? fs.readFileSync(sharedHashFile, 'utf-8').trim()
    : '';

  // 若本地是独立实体或指向外部健康目录的软链/Junction，直接放行；若是软链指向本上级共享池，则校验共享池哈希是否最新
  let isSymlinkToShared = false;
  try {
    const lst = fs.lstatSync(localNm);
    if (lst.isSymbolicLink()) {
      const targetExists = fs.existsSync(localNm);
      const real = targetExists ? fs.realpathSync(localNm) : '';
      const sharedReal = fs.existsSync(sharedNm) ? fs.realpathSync(sharedNm) : '';
      if (real && sharedReal && real === sharedReal) {
        isSymlinkToShared = true;
      } else if (targetExists && isNodeModulesHealthy(localNm)) {
        return {mode: 'local-symlink-ready', sharedRoot: path.dirname(real) || ROOT};
      } else {
        // 仅解绑已失效或不健康的软链/Windows Junction（不删目标目录），防后续 symlinkSync 抛 EEXIST
        try {
          fs.unlinkSync(localNm);
        } catch {
          fs.rmdirSync(localNm);
        }
      }
    } else if (isNodeModulesHealthy(localNm)) {
      return {mode: 'local-ready', sharedRoot: ROOT};
    }
  } catch {
    // localNm 不存在
  }

  if (isSymlinkToShared && isNodeModulesHealthy(sharedNm) && sharedHash === expectedHash) {
    return {mode: 'linked-shared-pool', sharedRoot: SHARED_NODE_ROOT};
  }

  try {
    fs.mkdirSync(SHARED_NODE_ROOT, {recursive: true});
    if (!isNodeModulesHealthy(sharedNm) || sharedHash !== expectedHash) {
      console.log(
        `[Bootstrap] 正在初始化/同步上级共享 Node 引擎池 (${SHARED_NODE_ROOT})，后续新歌将秒级复用...`
      );
      const pkgData = JSON.parse(fs.readFileSync(localPkgPath, 'utf-8'));
      const minimalSharedPkg = {
        name: 'kinostage-shared-node-pool',
        private: true,
        dependencies: pkgData.dependencies ?? {},
        devDependencies: pkgData.devDependencies ?? {},
      };
      fs.writeFileSync(
        path.join(SHARED_NODE_ROOT, 'package.json'),
        JSON.stringify(minimalSharedPkg, null, 2) + '\n',
        'utf-8'
      );
      const localLock = path.join(ROOT, 'package-lock.json');
      if (fs.existsSync(localLock)) {
        fs.copyFileSync(localLock, path.join(SHARED_NODE_ROOT, 'package-lock.json'));
      }
      runNpmInstall(SHARED_NODE_ROOT);
      fs.writeFileSync(sharedHashFile, expectedHash + '\n', 'utf-8');
    }

    if (!isSymlinkToShared) {
      fs.symlinkSync(path.resolve(sharedNm), localNm, 'junction');
    }
    return {mode: 'linked-shared-pool', sharedRoot: SHARED_NODE_ROOT};
  } catch (err) {
    console.warn(
      `[Bootstrap Fallback] 共享联接不可用 (${err instanceof Error ? err.message : String(err)})，回退至本地安装...`
    );
    runNpmInstall(ROOT);
    return {mode: 'fallback-local-install', sharedRoot: ROOT};
  }
}

function ensureListenProxy(masterWav, ffmpegBin) {
  if (!fs.existsSync(masterWav)) {
    return {listenProxyPath: null, listenProxyKB: null};
  }

  const workDir = path.join(ROOT, '_work');
  fs.mkdirSync(workDir, {recursive: true});
  const mp3Out = path.join(workDir, 'audio_listen.mp3');
  const m4aOut = path.join(workDir, 'audio_listen.m4a');
  const stamp = path.join(workDir, '.listen.sha256');
  const sha = fileSha256(masterWav);
  const saved = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8') : '';
  const cached = [mp3Out, m4aOut].find(f => saved.startsWith(sha + ':') &&
    fs.existsSync(f) && fs.statSync(f).size && saved === sha + ':' + fileSha256(f));
  if (cached) return {listenProxyPath: '_work/' + path.basename(cached), listenProxyKB: Math.round(fs.statSync(cached).size / 1024)};
  for (const [out, codec] of [[mp3Out, 'libmp3lame'], [m4aOut, 'aac']]) {
    if (!ffmpegBin) break;
    const tmp = `${out}.${process.pid}.tmp${path.extname(out)}`;
    try {
      const result = spawnSync(ffmpegBin,
        ['-v','error','-y','-i',masterWav,'-vn','-ar','44100','-ac','2','-c:a',codec,'-b:a','96k',tmp],
        {stdio: 'ignore', windowsHide: true});
      if (result.status !== 0 || !fs.statSync(tmp).size) continue;
      fs.renameSync(tmp, out);
      fs.rmSync(out === mp3Out ? m4aOut : mp3Out, {force: true});
      fs.writeFileSync(stamp, sha + ':' + fileSha256(out));
    } finally { fs.rmSync(tmp, {force: true}); }
    return {listenProxyPath: '_work/' + path.basename(out), listenProxyKB: Math.round(fs.statSync(out).size / 1024)};
  }
  return {listenProxyPath: null, listenProxyKB: null};
}

function discoverAndPrepareMedia(explicitAudioArg) {
  const masterWav = path.join(ROOT, 'public', 'audio', 'master.wav');
  fs.mkdirSync(path.dirname(masterWav), {recursive: true});

  const audioCandidates = [];
  const lyricCandidates = [];
  const scanDirs = [ROOT, path.join(ROOT, '_work'), path.join(ROOT, 'public', 'audio')];
  const ignoreNames = new Set([
    'README.md',
    'AGENTS.md',
    'GEMINI.md',
    'DIRECTOR_BRIEF.md',
    'requirements.txt',
    'audio_listen.mp3',
    'audio_listen.m4a',
    'whisper_transcript.txt',
  ]);

  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
      if (!ent.isFile()) continue;
      const lowerName = ent.name.toLowerCase();
      if (ignoreNames.has(ent.name) || lowerName.startsWith('audio_listen.')) continue;
      const full = path.join(dir, ent.name);
      if (path.resolve(full) === path.resolve(masterWav)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (AUDIO_EXTS.has(ext)) audioCandidates.push(rel);
      else if (LYRIC_EXTS.has(ext)) lyricCandidates.push(rel);
    }
  }

  const ffmpegBin = resolveFfmpegBinary(ROOT, {verifyGlobal: true});
  let audioStatus = fs.existsSync(masterWav) ? 'master-ready' : 'missing';
  let sourceAudioUsed = null;

  const exists = fs.existsSync(masterWav);
  const target = explicitAudioArg ?? (!exists && audioCandidates.length === 1 ? audioCandidates[0] : null);
  if (target) {
    const src = path.resolve(ROOT, target);
    if (!fs.existsSync(src) || !ffmpegBin) throw new Error('找不到输入音源或 FFmpeg，请核对 --audio。');
    sourceAudioUsed = path.relative(ROOT, src).split(path.sep).join('/');
    if (src !== masterWav && (!exists || fileSha256(src) !== fileSha256(masterWav))) {
      const tmp = `${masterWav}.${process.pid}.tmp.wav`;
      try {
        const res = spawnSync(ffmpegBin, ['-v','error','-xerror','-y','-i',src,'-vn','-ar','44100',
          '-ac','2','-c:a','pcm_s16le',tmp], {stdio: 'inherit', windowsHide: true});
        if (res.status !== 0 || fs.statSync(tmp).size <= 80) throw new Error('音源转换失败，未更新母带。');
        if (!exists || fileSha256(tmp) !== fileSha256(masterWav)) {
          if (exists && !process.argv.includes('--replace-master'))
            throw new Error('已有不同的 master.wav。确认换源请同时传 --audio <路径> --replace-master，然后重建账本。');
          fs.renameSync(tmp, masterWav);
          audioStatus = 'transcoded-to-master';
        }
      } finally { fs.rmSync(tmp, {force: true}); }
    }
  } else if (!exists && audioCandidates.length > 1) audioStatus = 'multiple-candidates-need-choice';

  const {listenProxyPath, listenProxyKB} = ensureListenProxy(masterWav, ffmpegBin);

  const rawLyricsPath = path.join(ROOT, '_work', 'raw_lyrics.txt');
  const rawLyricsPreview = fs.existsSync(rawLyricsPath)
    ? fs.readFileSync(rawLyricsPath, 'utf-8')
    : '';
  const hasRealLyrics = rawLyricsPreview.split(/\r?\n/).some((ln) => {
    const s = ln.trim();
    return Boolean(s) && !s.startsWith('#') && !s.includes('第一句示例歌词');
  });

  return {
    audioStatus,
    masterWavExists: fs.existsSync(masterWav),
    sourceAudioUsed,
    listenProxyPath,
    listenProxyKB,
    audioCandidates,
    lyricCandidates,
    rawLyricsPopulated: hasRealLyrics,
  };
}

function validateFontBinary(filePath, fileName) {
  const info = inspectFontBinary(filePath);
  if (!info.ok) {
    throw new Error(`${fileName}: ${info.error ?? '字体文件校验失败'}`);
  }
  return info;
}

async function handleFontFetch() {
  const rawFile = parseCliArg('--file');
  const url = parseCliArg('--url');
  if (!rawFile) {
    console.error('用法: npm run font:fetch -- --file <ExactFontFile.otf> [--url <https://...>]');
    process.exit(1);
  }

  const cleanName = path.basename(rawFile);
  const localFontsDir = path.join(ROOT, 'public', 'assets', 'fonts');
  fs.mkdirSync(localFontsDir, {recursive: true});
  fs.mkdirSync(SHARED_FONT_CACHE, {recursive: true});

  const localTarget = path.join(localFontsDir, cleanName);
  const cachedTarget = path.join(SHARED_FONT_CACHE, cleanName);
  // 每次只发布一个新字体，不改动已有字库，不占用建账或渲染的整项目锁。
  if (!tryLock(cachedTarget + '.lock')) throw new Error(`字体正在准备中，请稍后重试 ${cleanName}`);
  const copyReady = (source, target) => {
    const staging = target === localTarget ? path.join(ROOT, '_work') : SHARED_FONT_CACHE;
    fs.mkdirSync(staging, {recursive: true});
    const tmp = path.join(staging, `.font-${process.pid}.tmp`);
    try {
      fs.copyFileSync(source, tmp);
      fs.renameSync(tmp, target);
    } finally { fs.rmSync(tmp, {force: true}); }
  };

  if (fs.existsSync(localTarget)) {
    const info = validateFontBinary(localTarget, cleanName);
    if (!fs.existsSync(cachedTarget)) copyReady(localTarget, cachedTarget);
    console.log(
      `[Font Ready] 当前项目已存在有效字体 (${info.format.toUpperCase()}${info.mappedGlyphCount !== null ? `, ${info.mappedGlyphCount} glyphs` : ''}): public/assets/fonts/${cleanName}`
    );
    return;
  }

  if (fs.existsSync(cachedTarget)) {
    const info = validateFontBinary(cachedTarget, cleanName);
    copyReady(cachedTarget, localTarget);
    console.log(
      `[Font Cache Hit] 命中透明字体缓存 (${info.format.toUpperCase()}${info.mappedGlyphCount !== null ? `, ${info.mappedGlyphCount} glyphs` : ''}) -> public/assets/fonts/${cleanName}`
    );
    return;
  }

  if (!url) {
    console.error(
      `[Font Cache Miss] 共享缓存尚未收录 "${cleanName}"，请传入 --url "<开源字体直链>" 自动下载并缓存。`
    );
    process.exit(1);
  }

  const tmpDownload = path.join(SHARED_FONT_CACHE, `.${cleanName}.${process.pid}.part`);
  try {
    console.log(`[Font Fetch] 正在下载 "${cleanName}" ...`);
    const resp = await fetch(url, {
      redirect: 'follow',
      headers: {'User-Agent': 'KinoStage-FontFetcher/3.2.1'},
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    fs.writeFileSync(tmpDownload, buf);
    const info = validateFontBinary(tmpDownload, cleanName);
    fs.renameSync(tmpDownload, cachedTarget);
    copyReady(cachedTarget, localTarget);
    console.log(
      `[Font Cached & Deployed] "${cleanName}" (${(buf.length / 1024).toFixed(0)} KB, ${info.format.toUpperCase()}${info.mappedGlyphCount !== null ? `, ${info.mappedGlyphCount} glyphs` : ''}) 已部署至 public/assets/fonts/ 并写入共享缓存。`
    );
  } finally {
    if (fs.existsSync(tmpDownload)) fs.rmSync(tmpDownload, {force: true});
  }
}

async function main() {
  if (process.argv[2] === 'font') {
    await handleFontFetch();
    return;
  }

  enterProject(ROOT, true);
  const t0 = Date.now();
  const nodePool = ensureSharedNodeModules();
  const env = probeSystemEnvironment(ROOT);
  const media = discoverAndPrepareMedia(parseCliArg('--audio'));
  const sharedCorpusExists = fs.existsSync(
    path.join(WORKSPACE_PARENT, '_shared_pv_corpus', 'CATALOG.md')
  );
  const sharedVenvExists =
    fs.existsSync(path.join(WORKSPACE_PARENT, '_shared_pv_venv', 'bin', 'python')) ||
    fs.existsSync(path.join(WORKSPACE_PARENT, '_shared_pv_venv', 'Scripts', 'python.exe'));

  console.log(
    '[Bootstrap Ready]',
    JSON.stringify(
      {
        elapsedMs: Date.now() - t0,
        nodeModules: nodePool,
        sharedVenvExists,
        sharedCorpusExists,
        environment: env,
        media,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[Bootstrap Error]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
