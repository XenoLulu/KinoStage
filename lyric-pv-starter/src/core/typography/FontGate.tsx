import React, {useEffect, useMemo, useState} from 'react';
import {
  cancelRender,
  continueRender,
  delayRender,
  getRemotionEnvironment,
  staticFile,
} from 'remotion';
import {THEME_TOKENS, type LocalFontAsset} from '../../config/theme.tokens';

export type FontGateProps = {
  fonts?: LocalFontAsset[];
  children: React.ReactNode;
};

const loadedFontPromises = new Map<string, Promise<void>>();

function loadFontAssetOnce(item: LocalFontAsset): Promise<void> {
  const weight = item.weight !== undefined ? String(item.weight) : 'normal';
  const style = item.style ?? 'normal';
  const cacheKey = `${item.family}::${item.file}::${weight}::${style}`;

  const existing = loadedFontPromises.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    const fontSet = document.fonts as unknown as {
      add: (face: FontFace) => void;
    };
    const url = staticFile(`assets/fonts/${item.file}`);
    const face = new FontFace(item.family, `url("${url}")`, {
      weight,
      style,
    });
    const loaded = await face.load();
    fontSet.add(loaded);
  })().catch((err) => {
    loadedFontPromises.delete(cacheKey);
    throw err;
  });

  loadedFontPromises.set(cacheKey, task);
  return task;
}

/**
 * 本地字体确定性渲染门禁
 * 1. 主动通过 FontFace API 将 public/assets/fonts/ 中的字体注册至 document.fonts 并阻塞当前帧，杜绝无头渲染首帧 FOUT。
 * 2. 内置模块级 Promise 单例去重缓存，避免同一页面实例内（如 Studio 切换轨道或组件重挂载）重复下载解析大体积中文字体（不跨无头渲染独立 Tab 共享）。
 * 3. 组件提前卸载时幂等释放 delayRender 句柄防 28s 超时崩溃；无头渲染态字体缺失直接 cancelRender 拦截废片。
 */
export const FontGate: React.FC<FontGateProps> = ({
  fonts = THEME_TOKENS.fontAssets,
  children,
}) => {
  const fontsSignature = useMemo(
    () =>
      fonts
        .map(
          (f) =>
            `${f.family}:${f.file}:${f.weight ?? 'normal'}:${f.style ?? 'normal'}`
        )
        .join('|'),
    [fonts]
  );

  const [handle] = useState<number | null>(() =>
    fonts.length > 0 ? delayRender('Waiting for local PV fonts') : null
  );

  useEffect(() => {
    if (handle === null) return;

    let settled = false;
    const releaseOnce = () => {
      if (!settled) {
        settled = true;
        continueRender(handle);
      }
    };

    const fontSet = document.fonts as unknown as {
      ready: Promise<unknown>;
    };

    const loadAll = async () => {
      try {
        if (fonts.length > 0) {
          await Promise.all(fonts.map((item) => loadFontAssetOnce(item)));
          await fontSet.ready;
        }
        releaseOnce();
      } catch (err) {
        if (getRemotionEnvironment().isRendering) {
          settled = true;
          cancelRender(
            err instanceof Error
              ? err
              : new Error(`[FontGate] 本地字体加载失败: ${String(err)}`)
          );
          return;
        }
        console.warn('[FontGate] 本地字体预加载告警 (Studio 预览降级放行):', err);
        releaseOnce();
      }
    };

    void loadAll();

    return () => {
      releaseOnce();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontsSignature, handle]);

  return <>{children}</>;
};
