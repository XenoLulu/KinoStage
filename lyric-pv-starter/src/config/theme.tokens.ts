export interface LocalFontAsset {
  /** CSS font-family 名称 */
  family: string;
  /** public/assets/fonts/ 目录下的文件名 */
  file: string;
  /** 字重或可变字体轴范围（如 400、'700'、'100 900'） */
  weight?: string | number;
  style?: string;
}

/**
 * 纯白板主题变量占位（无预设画风倾向）
 * - 底座仅依赖 fontAssets（供 FontGate 预加载锁帧）、allowCustomGlyphs（preflight 缺字门禁开关）与 colors.background（兜底底色）；
 * - 其余色板、字体体系及跨段连续状态纯函数均可按本曲创意完全自由扩展或覆写。
 */
export const THEME_TOKENS = {
  colors: {
    background: '#000000',
    foreground: '#FFFFFF',
    accent: '#FFFFFF',
  },
  fonts: {
    primary: 'sans-serif',
    secondary: 'serif',
    mono: 'ui-monospace, monospace',
  },
  fontAssets: [] as LocalFontAsset[],
  /** 默认 false（preflight 严拦真实歌词缺字静默回退）；采用定制 PNG/SVG 艺术字标或仅登记西文 HUD 字体时可显式置 true 放行 */
  allowCustomGlyphs: false as boolean,
};
