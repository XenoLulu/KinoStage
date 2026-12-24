/**
 * 全仓共享运行时基础设施：
 * - Re-export env_probe.mjs 硬件/磁盘/VRAM/FFmpeg/文件摘要/物理锁；
 * - 全平台系统 Chrome/Edge --headless=new 托管层 + CDP SystemInfo 精准杀树 + 零僵尸回收；
 * - 双写接管 openBrowserMod.internalOpenBrowser 与 RenderInternals.internalOpenBrowser；
 * - 崩溃分类诊断与零解码容器完整性校验 (v3.2.1)。
 */
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
  openBrowser,
  RenderInternals,
  type ChromiumOptions,
  type OpenGlRenderer,
} from '@remotion/renderer';
import {
  checkLedgerLock,
  findBundledFfmpegDirs,
  isProcessAlive,
  parseCliArg,
  parsePositiveInt,
  probeAvailableMemoryGB,
  probeFreeDiskGB,
  probeNvidiaVram,
  probeSystemEnvironment,
  resolveFfmpegBinary,
  walkFilesSorted,
  type EnvCapacityTier,
  type EnvironmentReport,
} from './env_probe.mjs';

export {
  checkLedgerLock,
  findBundledFfmpegDirs,
  isProcessAlive,
  parseCliArg,
  parsePositiveInt,
  probeAvailableMemoryGB,
  probeFreeDiskGB,
  probeNvidiaVram,
  probeSystemEnvironment,
  resolveFfmpegBinary,
  walkFilesSorted,
  type EnvCapacityTier,
  type EnvironmentReport,
};

export type BrowserOptions = NonNullable<Parameters<typeof openBrowser>[1]>;
export type BrowserHandle = Awaited<ReturnType<typeof openBrowser>>;

const VALID_GL_RENDERERS = new Set<OpenGlRenderer>([
  'swangle',
  'angle',
  'egl',
  'swiftshader',
  'vulkan',
  'angle-egl',
]);

/**
 * 统一解析 Chromium GL 后端：默认返回 {}（交由原生自动选择），
 * 仅当显式设置环境变量 REMOTION_GL 时才透传覆盖。
 */
export function resolveChromiumOptions(): ChromiumOptions {
  const raw = process.env.REMOTION_GL?.trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'null') return {};
  if (VALID_GL_RENDERERS.has(raw as OpenGlRenderer)) {
    return {gl: raw as OpenGlRenderer};
  }
  throw new Error(
    `未知 REMOTION_GL="${raw}"，合法值: ${Array.from(VALID_GL_RENDERERS).join(' | ')} (或留空自动选择)`
  );
}

export interface OpenedBrowserSession {
  browser: BrowserHandle;
  browserExecutable: string | null;
  usedSystemGuiFallback: boolean;
}

export {verifyMediaContainer, type MediaVerifyOptions, type MediaVerifyResult} from './media';
export {renderMedia, selectComposition} from '@remotion/renderer';

function errorToText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err ?? '');
}

/**
 * 判断错误是否为沙盒/权限/IPC 拦截导致的浏览器启动阻断（不可靠 swangle 重试解决，应立即快失败并指引用户）
 */
export function isSandboxLaunchBlocked(err: unknown): boolean {
  const msg = errorToText(err).toLowerCase();
  return (
    msg.includes('eacces') ||
    msg.includes('eperm') ||
    msg.includes('access is denied') ||
    msg.includes('operation not permitted') ||
    msg.includes('permission denied') ||
    msg.includes('devtoolsactiveport') ||
    msg.includes('did not start the private headless renderer') ||
    msg.includes('failed to launch')
  );
}

/**
 * 判断错误是否为渲染期浏览器/GPU 崩溃（可销毁坏浏览器后切 swangle + 单并发重试一次）
 */
export function isBrowserCrashError(err: unknown): boolean {
  if (isSandboxLaunchBlocked(err)) return false;
  const msg = errorToText(err).toLowerCase();
  return (
    msg.includes('target closed') ||
    msg.includes('page crashed') ||
    msg.includes('protocol error') ||
    msg.includes('session closed') ||
    msg.includes('websocket is not open') ||
    msg.includes('execution context was destroyed') ||
    msg.includes('browser has disconnected') ||
    msg.includes('connection closed') ||
    msg.includes('econnreset')
  );
}

export function formatBrowserCrashAdvice(err: unknown): string {
  if (isSandboxLaunchBlocked(err)) {
    return (
      '[Sandbox/Launch Blocked] 浏览器进程启动或本地 CDP IPC 遭到沙盒/系统策略阻断。' +
      '请在非受限终端执行，或通过 REMOTION_BROWSER_EXECUTABLE 指定可运行浏览器路径。'
    );
  }
  if (isBrowserCrashError(err)) {
    return (
      '[Browser/GPU Crash] 渲染期间浏览器/GPU 进程意外中断。' +
      '可设置 REMOTION_GL=swangle（必要时加 REMOTION_SOFTWARE_COMPOSITE=1）并以低并发重试。'
    );
  }
  return `[Browser Error] ${errorToText(err)}`;
}

function getSystemGuiBrowserCandidates(): string[] {
  if (process.platform === 'win32') {
    const roots = [
      process.env['PROGRAMFILES'],
      process.env['PROGRAMFILES(X86)'],
      process.env['LOCALAPPDATA'],
    ].filter((v): v is string => Boolean(v));
    const suffixes = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ];
    const out: string[] = [];
    for (const r of roots) {
      for (const s of suffixes) out.push(path.join(r, ...s));
    }
    return out;
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
}

export function findSystemBrowserExecutable(): string | null {
  for (const candidate of getSystemGuiBrowserCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isHeadlessShellExecutable(exePath: string): boolean {
  return /chrome-headless-shell(?:\.exe)?$/i.test(path.basename(exePath));
}

function hasCachedHeadlessShell(projectRoot = process.cwd()): boolean {
  const remotionDir = path.join(projectRoot, 'node_modules', '.remotion', 'chrome-headless-shell');
  if (!fs.existsSync(remotionDir)) return false;
  try {
    return walkFilesSorted(remotionDir).some((f) => {
      if (!/(?:chrome-headless-shell(?:\.exe)?)$/i.test(path.basename(f))) return false;
      const binDir = path.dirname(f);
      // 校验同目录关键运行时伴生文件（防半解压残缺目录仅剩空壳 exe 触发 Windows spawn EFTYPE -4028）
      const hasIcu = fs.existsSync(path.join(binDir, 'icudtl.dat'));
      const sizeOk = fs.statSync(f).size > 100 * 1024;
      const hasIncompleteZip = fs
        .readdirSync(binDir)
        .some((name) => name.toLowerCase().endsWith('.zip'));
      return hasIcu && sizeOk && !hasIncompleteZip;
    });
  } catch {
    return false;
  }
}

const managedBrowserExecutableMap = new WeakMap<BrowserHandle, string>();

interface ManagedBrowserRecord {
  browser: BrowserHandle | null;
  trackedPids: Set<number>;
  userDataDir: string;
  closeSync: () => void;
  closeAsync: () => Promise<void>;
}

const activeManagedBrowsers = new Set<ManagedBrowserRecord>();
let exitHooksInstalled = false;
let staleTempSwept = false;
let internalPatchInstalled = false;

function killProcessTreeSync(pids: ReadonlySet<number>) {
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 4000,
        });
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // 进程已退出
          }
        }
      }
    } catch {
      // 忽略已退出进程
    }
  }
}

function removeDirBestEffortSync(dir: string) {
  if (!dir || !fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});
  } catch {
    // 忽略瞬时句柄占用
  }
}

function installProcessExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;

  const cleanupAllSync = () => {
    for (const rec of Array.from(activeManagedBrowsers)) {
      try {
        rec.closeSync();
      } catch {
        // 忽略清理期异常
      }
    }
    activeManagedBrowsers.clear();
  };

  process.once('exit', cleanupAllSync);
  process.once('SIGINT', () => {
    cleanupAllSync();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    cleanupAllSync();
    process.exit(143);
  });
}

// 只回收有本程序标记，且控制进程和浏览器均已退出的临时目录。
function cleanupStaleBrowserTempDirs() {
  if (staleTempSwept) return;
  staleTempSwept = true;
  const tmp = os.tmpdir();
  try {
    for (const ent of fs.readdirSync(tmp, {withFileTypes: true})) {
      if (!ent.isDirectory() || !/^kinostage-browser-[a-zA-Z0-9]+$/.test(ent.name)) continue;
      const dir = path.join(tmp, ent.name);
      try {
        const info = JSON.parse(fs.readFileSync(path.join(dir, '.kinostage-owner'), 'utf8'));
        if (info.dir === ent.name && [info.host, info.browser].every(pid =>
          Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid))) removeDirBestEffortSync(dir);
      } catch { /* 无归属记录的目录保持原状 */ }
    }
  } catch { /* 临时目录不可枚举 */ }
}

/**
 * 统一回收所有托管浏览器（包含渲染中途由 Remotion replaceBrowser 替换创建的新实例）
 */
export async function closeAllManagedBrowsers(): Promise<void> {
  const snapshot = Array.from(activeManagedBrowsers);
  await Promise.all(
    snapshot.map(async (rec) => {
      try {
        if (rec.browser) {
          await rec.browser.close(true, 'info', false).catch(async () => {
            await rec.closeAsync();
          });
        } else {
          await rec.closeAsync();
        }
      } catch {
        rec.closeSync();
      }
    })
  );
}

interface InternalOpenBrowserParams {
  browser: string;
  browserExecutable: string | null;
  chromiumOptions: ChromiumOptions;
  forceDeviceScaleFactor?: number;
  indent: boolean;
  viewport: {width: number; height: number; deviceScaleFactor: number} | null;
  logLevel: string;
  onBrowserDownload?: unknown;
}

function buildHeadlessNewArgs(params: {
  userDataDir: string;
  chromiumOptions: ChromiumOptions;
  forceDeviceScaleFactor?: number;
}): string[] {
  const {userDataDir, chromiumOptions, forceDeviceScaleFactor} = params;
  const args: string[] = [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--ignore-gpu-blocklist',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-media-suspend',
    '--force-color-profile=srgb',
    '--mute-audio',
    '--hide-scrollbars',
    '--enable-automation',
    '--font-render-hinting=none',
    '--disable-frame-rate-limit',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-component-update',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,BackForwardCache,AudioServiceOutOfProcess',
  ];

  if (process.platform === 'linux') {
    args.push('--no-zygote', '--disable-setuid-sandbox');
  }

  const gl = chromiumOptions.gl;
  if (gl === 'swangle') {
    args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  } else if (gl === 'swiftshader') {
    args.push('--use-gl=swiftshader', '--enable-unsafe-swiftshader');
  } else if (gl === 'angle-egl') {
    args.push('--use-gl=angle', '--use-angle=gl-egl');
  } else if (gl === 'vulkan') {
    args.push(
      '--use-angle=vulkan',
      '--use-vulkan=swiftshader',
      '--disable-vulkan-fallback-to-gl-for-testing'
    );
  } else if (gl) {
    args.push(`--use-gl=${gl}`);
  }

  // 默认保留硬件合成以兼顾重 3D 吞吐；仅当显式开启 REMOTION_SOFTWARE_COMPOSITE=1 时退回软件合成
  if (process.env.REMOTION_SOFTWARE_COMPOSITE === '1') {
    args.push('--disable-gpu-compositing', '--disable-gpu-rasterization');
  }

  if (typeof forceDeviceScaleFactor === 'number' && Number.isFinite(forceDeviceScaleFactor)) {
    args.push(`--force-device-scale-factor=${forceDeviceScaleFactor}`);
  }
  if (chromiumOptions.ignoreCertificateErrors) {
    args.push('--ignore-certificate-errors');
  }
  if (chromiumOptions.disableWebSecurity) {
    args.push('--disable-web-security');
  }
  if (chromiumOptions.userAgent) {
    args.push(`--user-agent=${chromiumOptions.userAgent}`);
  }

  args.push('--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank');
  return args;
}

/**
 * 全平台现代 Chrome/Edge --headless=new 托管启动器：
 * 1. 绕开 Remotion 4.0.240 的 --headless=old 与 stderr 竞态（Windows Edge 159 / Chrome 132+ 启动交接）；
 * 2. 通过 CDP SystemInfo.getProcessInfo 追踪真实 browser PID，绝不遗留僵尸进程树；
 * 3. 预热并保活初始 about:blank 页（不关闭），消除 Browser.js L143 二次异常与关末页进程自杀。
 */
async function openSystemChromiumHeadlessNew(
  exePath: string,
  options: {
    chromiumOptions?: ChromiumOptions;
    forceDeviceScaleFactor?: number;
    viewport?: {width: number; height: number; deviceScaleFactor: number} | null;
  } = {}
): Promise<BrowserHandle> {
  installProcessExitHooks();
  cleanupStaleBrowserTempDirs();

  const req = createRequire(import.meta.url);
  const distDir = path.dirname(req.resolve('@remotion/renderer'));
  const {HeadlessBrowser} = req(path.join(distDir, 'browser', 'Browser.js')) as {
    HeadlessBrowser: new (cfg: unknown) => BrowserHandle;
  };
  const {NodeWebSocketTransport} = req(
    path.join(distDir, 'browser', 'NodeWebSocketTransport.js')
  ) as {
    NodeWebSocketTransport: {
      create: (url: string) => Promise<{
        send: (msg: string) => void;
        close: () => void;
        rememberEventLoop?: () => void;
        forgetEventLoop?: () => void;
        onclose?: () => void;
      }>;
    };
  };
  const {Connection} = req(path.join(distDir, 'browser', 'Connection.js')) as {
    Connection: new (transport: unknown) => {
      send: (method: string, params?: unknown) => Promise<{value?: unknown}>;
      dispose: () => void;
      on: (event: string, fn: (...args: unknown[]) => void) => void;
    };
  };
  const {addHeadlessBrowser} = req(path.join(distDir, 'browser-instances.js')) as {
    addHeadlessBrowser: (b: BrowserHandle) => void;
  };

  const userDataDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'kinostage-browser-')
  );
  const chromiumOptions = options.chromiumOptions ?? {};
  const args = buildHeadlessNewArgs({
    userDataDir,
    chromiumOptions,
    forceDeviceScaleFactor: options.forceDeviceScaleFactor,
  });

  const trackedPids = new Set<number>();
  const child = spawn(exePath, args, {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  if (typeof child.pid === 'number' && child.pid > 0) {
    trackedPids.add(child.pid);
  }

  let spawnError: Error | undefined;
  let nonZeroExitCode: number | null = null;
  let nonZeroExitAt = 0;
  let childExited = false;
  let resolveExit!: () => void;
  const childExitPromise = new Promise<void>((res) => {
    resolveExit = res;
  });

  child.once('error', (err) => {
    spawnError = err;
    childExited = true;
    resolveExit();
  });
  child.once('exit', (code) => {
    childExited = true;
    if (child.pid) trackedPids.delete(child.pid);
    if (typeof code === 'number' && code !== 0) {
      nonZeroExitCode = code;
      nonZeroExitAt = Date.now();
    }
    resolveExit();
  });

  let transport:
    | {
        send: (msg: string) => void;
        close: () => void;
        rememberEventLoop?: () => void;
        forgetEventLoop?: () => void;
      }
    | undefined;
  let closed = false;

  const closeSync = () => {
    if (!activeManagedBrowsers.has(record)) return;
    closed = true;
    activeManagedBrowsers.delete(record);
    try {
      transport?.close();
    } catch {
      // 忽略关闭传输异常
    }
    killProcessTreeSync(trackedPids);
    removeDirBestEffortSync(userDataDir);
  };

  const closeAsync = async () => {
    if (closed) return;
    closed = true;
    if (transport) {
      try {
        transport.send(JSON.stringify({id: 2147483646, method: 'Browser.close'}));
      } catch {
        // 传输可能已断开
      }
      await Promise.race([
        childExitPromise,
        delay(400),
      ]);
      try {
        transport.close();
      } catch {
        // 忽略关闭异常
      }
    }
    killProcessTreeSync(trackedPids);
    await fs.promises
      .rm(userDataDir, {recursive: true, force: true, maxRetries: 4, retryDelay: 150})
      .catch(() => removeDirBestEffortSync(userDataDir));
    activeManagedBrowsers.delete(record);
  };

  const record: ManagedBrowserRecord = {
    browser: null,
    trackedPids,
    userDataDir,
    closeSync,
    closeAsync,
  };
  activeManagedBrowsers.add(record);

  try {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + 24_000;
    while (!transport && Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (nonZeroExitCode !== null && Date.now() - nonZeroExitAt > 600) {
        throw new Error(
          `系统浏览器启动提前退出 (exit=${nonZeroExitCode}, exe=${exePath})，无法建立 DevToolsActivePort`
        );
      }
      const raw = await fs.promises.readFile(portFile, 'utf-8').catch(() => '');
      const [portStr, route] = raw.trim().split(/\r?\n/);
      if (/^\d+$/.test(portStr ?? '') && route?.startsWith('/devtools/browser/')) {
        try {
          transport = await NodeWebSocketTransport.create(
            `ws://127.0.0.1:${portStr}${route}`
          );
          break;
        } catch {
          // 端口文件刚写入但监听尚未完全就绪，稍候重试
        }
      }
      await delay(60);
    }

    if (!transport) {
      throw new Error(
        `系统浏览器在 24s 内未建立 DevToolsActivePort (did not start the private headless renderer, exe=${exePath}, childExited=${childExited})`
      );
    }

    const connection = new Connection(transport);

    // 启动器交接后的真实 PID 来自根 Target，不能用启动命令的 PID 代替。
    let rootPid: number | undefined;
    for (let attempt = 0; !rootPid && attempt < 2; attempt++) {
      const reply = await Promise.race([
        connection.send('SystemInfo.getProcessInfo').catch(() => null),
        delay(2000, null, {ref: false}),
      ]);
      const data = reply?.value as {processInfo?: Array<{type: string; id: number}>} | undefined;
      rootPid = data?.processInfo?.find(p => p.type === 'browser' && p.id > 0)?.id;
    }
    if (!rootPid) throw new Error('未能获取浏览器根进程 PID，已停止本次渲染。');
    trackedPids.add(rootPid);
    fs.writeFileSync(path.join(userDataDir, '.kinostage-owner'), JSON.stringify({
      dir: path.basename(userDataDir), host: process.pid, browser: rootPid,
    }));

    const runner = {
      connection,
      listeners: [],
      deleteBrowserCaches: () => undefined,
      rememberEventLoop: () => transport?.rememberEventLoop?.(),
      forgetEventLoop: () => transport?.forgetEventLoop?.(),
      closeProcess: closeAsync,
    };

    const defaultViewport = options.viewport ?? {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
    };

    const browser = new HeadlessBrowser({
      connection,
      runner,
      defaultViewport,
    });
    record.browser = browser;

    await connection.send('Target.setDiscoverTargets', {discover: true});
    await browser.waitForTarget((t) => t.type() === 'page', {
      timeout: 15_000,
    });
    // 预热缓存初始 about:blank 页且绝不关闭：
    // 1) 规避 Browser.js:143 在 closeProcess() 后首次 attach 已死页面抛二次异常；
    // 2) 防止 --headless=new 在关掉最后一个渲染页时整个浏览器进程自动退出。
    await browser.pages('info', false);

    addHeadlessBrowser(browser);
    return browser;
  } catch (err) {
    await closeAsync();
    throw err;
  }
}

/**
 * 双写接管 openBrowserMod.internalOpenBrowser 与 RenderInternals.internalOpenBrowser：
 * 1. 让 Remotion 内部 render-frames.js:426 (replaceBrowser) / render-still.js / get-browser-instance.js
 *    在崩溃重启或未传 puppeteerInstance 时全部走 --headless=new 托管层；
 * 2. 自动补全 browserExecutable 并把替换实例登记进 activeManagedBrowsers 统一收尸。
 */
export function installInternalOpenBrowserGuard(): void {
  if (internalPatchInstalled) return;
  try {
    const req = createRequire(import.meta.url);
    const distDir = path.dirname(req.resolve('@remotion/renderer'));
    const openBrowserMod = req(path.join(distDir, 'open-browser.js')) as {
      internalOpenBrowser?: (opts: InternalOpenBrowserParams) => Promise<BrowserHandle>;
    };
    const orig = openBrowserMod.internalOpenBrowser;
    if (typeof orig !== 'function') return;

    const internalsObj = RenderInternals as unknown as {
      internalOpenBrowser?: (opts: InternalOpenBrowserParams) => Promise<BrowserHandle>;
    };
    if (
      internalsObj.internalOpenBrowser &&
      internalsObj.internalOpenBrowser !== orig
    ) {
      console.warn(
        '[Runtime Guard] 检测到 open-browser.js 与 RenderInternals 引用分叉（疑似 --preserve-symlinks），已尝试同步双写接管。'
      );
    }

    const wrapped = async (
      opts: InternalOpenBrowserParams
    ): Promise<BrowserHandle> => {
      const envExec = process.env.REMOTION_BROWSER_EXECUTABLE?.trim() || null;
      let resolvedExe = opts.browserExecutable ?? envExec;
      if (!resolvedExe && !hasCachedHeadlessShell()) {
        resolvedExe = findSystemBrowserExecutable();
      }
      const chromiumOptions = opts.chromiumOptions ?? {};
      const wantHeadless = chromiumOptions.headless !== false;

      if (
        resolvedExe &&
        wantHeadless &&
        !isHeadlessShellExecutable(resolvedExe)
      ) {
        const managed = await openSystemChromiumHeadlessNew(resolvedExe, {
          chromiumOptions,
          forceDeviceScaleFactor: opts.forceDeviceScaleFactor,
          viewport: opts.viewport,
        });
        managedBrowserExecutableMap.set(managed, resolvedExe);
        return managed;
      }

      try {
        return await orig({
          ...opts,
          browserExecutable: resolvedExe,
          chromiumOptions,
        });
      } catch (err) {
        // 默认 chrome-headless-shell 启动受阻（半解压残缺 EFTYPE / 未签名被拦截 EACCES / 缺 DLL）时，
        // 统一兜底回退至系统已签名 Chrome/Edge --headless=new（涵盖 Remotion 内部 replaceBrowser 路径）
        const fallbackExe =
          !resolvedExe || isHeadlessShellExecutable(resolvedExe)
            ? findSystemBrowserExecutable()
            : null;
        if (fallbackExe && wantHeadless) {
          console.warn(
            `[Browser Fallback] 默认无头浏览器启动受阻 (${errorToText(err)})，自动切换至本机浏览器: ${fallbackExe}`
          );
          const managed = await openSystemChromiumHeadlessNew(fallbackExe, {
            chromiumOptions,
            forceDeviceScaleFactor: opts.forceDeviceScaleFactor,
            viewport: opts.viewport,
          });
          managedBrowserExecutableMap.set(managed, fallbackExe);
          return managed;
        }
        throw err;
      }
    };

    openBrowserMod.internalOpenBrowser = wrapped;
    internalsObj.internalOpenBrowser = wrapped;
    internalPatchInstalled = openBrowserMod.internalOpenBrowser === wrapped && internalsObj.internalOpenBrowser === wrapped;
  } catch (err) {
    console.warn(
      `[Runtime Guard] 接管 internalOpenBrowser 跳过: ${errorToText(err)}`
    );
  }
}

// 模块加载时立即安装守卫，覆盖所有下游 Remotion API
installInternalOpenBrowserGuard();

export async function openResilientBrowser(
  options: BrowserOptions = {}
): Promise<OpenedBrowserSession> {
  installInternalOpenBrowserGuard();

  const normalizedOptions: BrowserOptions = {
    ...options,
    chromiumOptions: options.chromiumOptions ?? resolveChromiumOptions(),
  };

  const envExec = process.env.REMOTION_BROWSER_EXECUTABLE?.trim();
  if (envExec) {
    const browser = await openBrowser('chrome', {
      ...normalizedOptions,
      browserExecutable: envExec,
    });
    return {
      browser,
      browserExecutable: envExec,
      usedSystemGuiFallback: !isHeadlessShellExecutable(envExec),
    };
  }

  if (normalizedOptions.browserExecutable) {
    const browser = await openBrowser('chrome', normalizedOptions);
    return {
      browser,
      browserExecutable: normalizedOptions.browserExecutable,
      usedSystemGuiFallback: !isHeadlessShellExecutable(
        normalizedOptions.browserExecutable
      ),
    };
  }

  const systemBrowser = findSystemBrowserExecutable();
  if (!hasCachedHeadlessShell() && systemBrowser) {
    const browser = await openBrowser('chrome', {
      ...normalizedOptions,
      browserExecutable: systemBrowser,
    });
    return {
      browser,
      browserExecutable: systemBrowser,
      usedSystemGuiFallback: true,
    };
  }

  try {
    const browser = await openBrowser('chrome', normalizedOptions);
    const resolvedFallback = managedBrowserExecutableMap.get(browser) ?? null;
    return {
      browser,
      browserExecutable: resolvedFallback,
      usedSystemGuiFallback: Boolean(resolvedFallback),
    };
  } catch (err) {
    if (!systemBrowser) throw err;
    const reason = errorToText(err);
    console.warn(
      `[Browser Fallback] 默认无头浏览器启动受阻 (${reason})，切换至本机浏览器: ${systemBrowser}`
    );
    const browser = await openBrowser('chrome', {
      ...normalizedOptions,
      browserExecutable: systemBrowser,
    });
    return {
      browser,
      browserExecutable: systemBrowser,
      usedSystemGuiFallback: true,
    };
  }
}
