#!/usr/bin/env node
/**
 * _shared_pv_corpus/tools/corpus.mjs (v4.0 物理催化剂 7 字段双视图维护器)
 *
 * 子命令：
 *   node tools/corpus.mjs lint                                             -> 校验原子卡、剧作集及已生成的双目录
 *   node tools/corpus.mjs build                                            -> 执行 lint 并自动双表编译 CATALOG.md（纯代码与通用）与 CROSS_MEDIA.md（跨媒介专目）
 *   node tools/corpus.mjs new "机制标题" [--cat seam-transition] [--media 通用] -> 顺延编号生成 7 字段 9 行新原子卡骨架
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ATOMS_DIR = path.join(ROOT, 'atoms');
const CATALOG_PATH = path.join(ROOT, 'CATALOG.md');
const CROSS_MEDIA_PATH = path.join(ROOT, 'CROSS_MEDIA.md');

const CATEGORIES = new Map([
  ['time-counterpoint', '声画时间与节奏对位'],
  ['camera-perspective', '空间运镜与透视畸变'],
  ['seam-transition', '剪辑接缝与无痕转场'],
  ['framing-eyetrace', '视线引导与维度破框'],
  ['form-kinetics', '形态动力学与排印相变'],
  ['optics-texture', '光学合成与精密肌理'],
]);

const MEDIA_TIERS = new Set(['纯代码核心', '通用', '双态枢纽', '跨媒介核心']);

const DRAFT_TITLE = '待填写纯物理机制名称';
const DRAFT_FIELDS = {
  '大师坐标': '1–2 位历史大师或经典光学、剪辑、排印传统坐标',
  '感知意图': '用纯物理与视知觉心理语言描述该机制达成的抽象戏剧张力',
  '共享不变量': '跨越帧间、切点或媒介边界严格保持恒定的守恒量、导数或几何锚点',
  '物理法则': '精确数学方程、帧率整除比、阈值区间或时序相变包络',
  '双态延展': '【纯代码】矢量、排印、2.5D 或三维着色器高阶化用 ｜ 【跨媒介】连续影像、透明表演层或离线渲染底板合流化用',
  '破功红线': '1–2 条最易导致廉价感或物理穿帮的硬禁令',
};
const REQUIRED_FIELDS = ['分类', ...Object.keys(DRAFT_FIELDS)];

const FORBIDDEN_RULES = [
  { re: /副歌专用|仅用于副歌|仅限主歌|桥段专用|尾奏专用/, allowMaster: true, reason: '曲式段落死绑定' },
  { re: /赛博朋克|二次元|术力口|病娇风|古风专用|摇滚专用|电音专用|慢歌专用/, allowMaster: true, reason: '流派或题材表皮死绑定' },
  {
    re: /\b(?:Stage25D|DepthPlane|CameraRig2D|StageShell|useSceneTime|useCurrentFrame|PostFXRack|seamMath|MotionPlate|OffthreadVideo|LyricSlot|FontGate|ThreeStage|GlbActor|Remotion|DIRECTOR_BRIEF|sections\.manifest)\b/,
    reason: '特定渲染宿主 API 或仓内约定侵入通用层（须收敛至 adapters/）',
  },
  {
    re: /\b(?:ComfyUI|Midjourney|Runway|Kling|Sora|Veo|Blender|After Effects|Premiere|DaVinci|Nuke|Houdini|Cinema 4D|Maya|Photoshop|React|Three\.js|GSAP|Tailwind|WebGL)\b/i,
    reason: '具体外部软件、生成模型或前端框架名侵入通用层',
  },
  { re: /#[0-9a-fA-F]{3,8}\b/, reason: '固定十六进制色号硬编码（应使用抽象明度或动态范围表达）' },
  { re: /~/, reason: '存在英文波浪号 "~"（数字或时间范围须统一使用短横 "–"）' },
  {
    re: /<(?:div|span|svg|rect|clipPath|feGaussianBlur|feColorMatrix|feTurbulence|canvas|video|img)\b|\b(?:cubic-bezier|clip-path|mix-blend-mode|fontVariationSettings|matrix3d|preserve-3d|translate3d|will-change)\b|overflow:\s*hidden/i,
    reason: '特定 HTML/SVG 标签或 CSS 专有属性名侵入通用物理层',
  },
];

function parseAtom(filePath) {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const fileName = path.basename(filePath);
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const lines = normalized.split('\n');
  const headMatch = lines[0]?.match(/^#\s+(ATOM-\d{3,4})\s*·\s*(.+)$/);
  if (!headMatch) {
    throw new Error(`${fileName}: 缺少标准标题行 "# ATOM-XXX · 标题"`);
  }
  const fields = {};
  for (const line of lines) {
    const m = line.match(/^-\s+\*\*([^*]+)\*\*：(.+)$/);
    if (m) fields[m[1].trim()] = m[2].trim();
  }
  const catLine = fields['分类'] || '';
  const catMatch = catLine.match(/`([a-z-]+)`/);
  const mediaMatch = catLine.match(/｜\s*\*\*适用媒介\*\*：`?([^`\s｜]+)`?/);
  return {
    id: headMatch[1].trim(),
    title: headMatch[2].trim(),
    category: catMatch ? catMatch[1] : '',
    media: mediaMatch ? mediaMatch[1].trim() : '',
    fields,
    lines,
    raw: normalized,
    fileName,
  };
}

function loadAtoms() {
  if (!fs.existsSync(ATOMS_DIR)) return [];
  return fs
    .readdirSync(ATOMS_DIR)
    .filter((f) => /^ATOM-\d+\.md$/i.test(f))
    .sort()
    .map((f) => parseAtom(path.join(ATOMS_DIR, f)));
}

function runLint() {
  const atoms = loadAtoms();
  const errors = [];
  const seen = new Set();

  for (const a of atoms) {
    if (seen.has(a.id)) errors.push(`[重复编号] ${a.fileName}: ${a.id}`);
    seen.add(a.id);

    if (`${a.id}.md` !== a.fileName) {
      errors.push(`[文件名失配] ${a.fileName} 标题编号为 ${a.id}`);
    }
    if (a.lines.length !== 9 || a.lines[1] !== '') {
      errors.push(`[格式行数越界] ${a.fileName}: 期望标准 9 行（1 行标题 + 1 行空行 + 7 行字段），实测 ${a.lines.length} 行`);
    }
    if (!CATEGORIES.has(a.category)) {
      errors.push(`[非法分类] ${a.fileName}: "${a.category}" 不在六大标准物理分类中`);
    }
    if (!MEDIA_TIERS.has(a.media)) {
      errors.push(`[非法适用媒介] ${a.fileName}: "${a.media}" 不在四态枚举中（纯代码核心 / 通用 / 双态枢纽 / 跨媒介核心）`);
    }
    if (!a.title || a.title === DRAFT_TITLE) errors.push(`[未完成] ${a.fileName} 标题待填写`);
    for (const req of REQUIRED_FIELDS) {
      if (!a.fields[req] || (req !== '双态延展' && a.fields[req] === DRAFT_FIELDS[req])) {
        errors.push(`[未完成] ${a.fileName} 请填写 "${req}"`);
      }
    }
    const dual = a.fields['双态延展'] || '';
    for (const hint of DRAFT_FIELDS['双态延展'].split(' ｜ ')) {
      const tag = hint.slice(0, hint.indexOf('】') + 1);
      if (dual.includes(hint) || !new RegExp(tag + '\\s*[^\\s【｜|]').test(dual)) {
        errors.push(`[双态延展缺项] ${a.fileName} 请填写 ${tag} 后的内容`);
      }
    }
    // 跨卡检查包括标题与历史坐标。历史坐标仅放行作品背景和流派描述。
    for (const ref of a.raw.match(/ATOM-\d{3,4}(?!\d)/gi) || []) {
      if (ref.toUpperCase() !== a.id) errors.push(`[跨卡耦合阻断] ${a.fileName} 引用了 ${ref}`);
    }
    const body = a.lines.filter(ln => !ln.startsWith('- **大师坐标**：')).join('\n');
    for (const rule of FORBIDDEN_RULES) {
      const m = (rule.allowMaster ? body : a.raw).match(rule.re);
      if (m) errors.push(`[耦合污染阻断] ${a.fileName} 检出 "${m[0]}"，${rule.reason}`);
    }
  }

  const archPath = path.join(ROOT, 'ARCHETYPES.md');
  if (fs.existsSync(archPath)) {
    const arch = fs.readFileSync(archPath, 'utf-8');
    if (/ATOM-\d{3,4}(?!\d)/i.test(arch)) {
      errors.push('[跨层耦合阻断] ARCHETYPES.md 严禁硬编码引用具体 ATOM 编号');
    }
    for (const rule of FORBIDDEN_RULES) {
      const m = arch.match(rule.re);
      if (m) errors.push(`[宿主耦合阻断] ARCHETYPES.md: 检出 "${m[0]}" — ${rule.reason}`);
    }
  }

  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    console.error(`[Corpus Lint Blocked] 检出 ${errors.length} 项规范错误。`);
    process.exit(1);
  }
  return atoms;
}

function escapeCell(text) {
  return (text || '').replace(/\|/g, '｜');
}

function runBuild(write) {
  const atoms = runLint();

  // 1. 生成主目录 CATALOG.md（自动剔除 "跨媒介核心"，保障纯代码/文字 PV 零稀释查阅）
  const mainAtoms = atoms.filter((a) => a.media !== '跨媒介核心');
  const mainOut = [
    '# 纯视听技法原语一页速查目录 (`CATALOG.md`)',
    '',
    '> **按需查阅与原创重构原则**：本目录**不是**开局必选的拼盘菜单。请始终先从当前曲目的声学呼吸与内核意象立出原创构想；仅当某一段落或切点遇具体视听物理、镜头、转场难题时按需查阅，提炼底层数学/物理不变量并以本曲视觉语言原创重构（**不照搬原卡案例外观，也不在策划与源码中残留 `ATOM-XXX` 编号**）。宏观剧作拓扑见同级 [`ARCHETYPES.md`](ARCHETYPES.md)，若本曲合流外部连续视频或透明动态表演层则跨媒介衔接专目见同级 [`CROSS_MEDIA.md`](CROSS_MEDIA.md)，宿主薄映射见 [`adapters/REMOTION_BRIDGE.md`](adapters/REMOTION_BRIDGE.md)。',
    '',
  ];

  for (const [slug, label] of CATEGORIES.entries()) {
    const group = mainAtoms.filter((a) => a.category === slug);
    if (group.length === 0) continue;
    mainOut.push(`## ${label} (\`${slug}\`)`, '');
    mainOut.push('| 编号 | 适用媒介 | 纯物理机制 | 适用戏剧张力与感知意图 | 跨帧共享不变量 |');
    mainOut.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const a of group) {
      mainOut.push(
        `| [\`${a.id}\`](atoms/${a.fileName}) | \`${a.media}\` | **${escapeCell(a.title)}** | ${escapeCell(a.fields['感知意图'])} | ${escapeCell(a.fields['共享不变量'])} |`
      );
    }
    mainOut.push('');
  }

  // 2. 生成跨媒介衔接专目 CROSS_MEDIA.md（仅收 "跨媒介核心" + "双态枢纽"）
  const crossCore = atoms.filter((a) => a.media === '跨媒介核心');
  const crossHub = atoms.filter((a) => a.media === '双态枢纽');
  const crossOut = [
    '# 跨媒介纯物理桥接一页速查专目 (`CROSS_MEDIA.md`)',
    '',
    '> **按需合流导读**：本表专为合流**外部连续视频底板、透明通道动态表演层、离线三维渲染或实拍素材**与 **60fps 程序化代码秩序引擎**的项目自动编译，与纯代码/文字 PV 主目录 [`CATALOG.md`](CATALOG.md) 物理分离互不稀释。查阅时可结合 [`CATALOG.md`](CATALOG.md) 中的全部 `通用` 视听规律协同使用；底层引擎映射见 [`adapters/REMOTION_BRIDGE.md`](adapters/REMOTION_BRIDGE.md)。',
    '',
  ];

  for (const [title, group] of [
    ['一、 连续影像 ↔ 代码引擎专属桥接（`跨媒介核心`）', crossCore],
    ['二、 跨媒介合流高频光学、遮挡与时空枢纽（`双态枢纽`）', crossHub],
  ]) {
    if (!group.length) continue;
    crossOut.push(`## ${title}`, '');
    crossOut.push('| 编号 | 物理维度 | 纯物理机制 | 适用戏剧张力与感知意图 | 跨帧共享不变量 |');
    crossOut.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const a of group) {
      crossOut.push(
        `| [\`${a.id}\`](atoms/${a.fileName}) | ${CATEGORIES.get(a.category)} | **${escapeCell(a.title)}** | ${escapeCell(a.fields['感知意图'])} | ${escapeCell(a.fields['共享不变量'])} |`
      );
    }
    crossOut.push('');
  }

  for (const [file, lines] of [[CATALOG_PATH, mainOut], [CROSS_MEDIA_PATH, crossOut]]) {
    const next = lines.join('\n');
    if (write) fs.writeFileSync(file, next, 'utf8');
    else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== next) {
      console.error(`[目录不同步] ${path.basename(file)} 请运行 node tools/corpus.mjs build`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    const mode = write ? 'Build' : 'Lint';
    console.log(`[Corpus ${mode} OK] ${atoms.length} 张卡，主表 ${mainAtoms.length}，跨媒介专目 ${crossCore.length + crossHub.length}，交集 ${crossHub.length}。`);
  }
}

function runNew(argv) {
  const title = argv[3] && !argv[3].startsWith('--') ? argv[3] : DRAFT_TITLE;
  const catIdx = argv.indexOf('--cat');
  const cat = catIdx >= 0 && argv[catIdx + 1] ? argv[catIdx + 1] : 'seam-transition';
  const catLabel = CATEGORIES.get(cat);
  if (!catLabel) {
    console.error(`未知分类 "${cat}"，可选: ${[...CATEGORIES.keys()].join(' | ')}`);
    process.exit(1);
  }
  const mediaIdx = argv.indexOf('--media');
  const media = mediaIdx >= 0 && argv[mediaIdx + 1] ? argv[mediaIdx + 1] : '通用';
  if (!MEDIA_TIERS.has(media)) {
    console.error(`未知适用媒介 "${media}"，可选: ${[...MEDIA_TIERS].join(' | ')}`);
    process.exit(1);
  }
  const atoms = loadAtoms();
  const maxNum = atoms.reduce((m, a) => Math.max(m, Number.parseInt(a.id.split('-')[1], 10) || 0), 0);
  const nextId = `ATOM-${String(maxNum + 1).padStart(3, '0')}`;
  const dst = path.join(ATOMS_DIR, `${nextId}.md`);
  const tpl = `# ${nextId} · ${title}

- **分类**：\`${cat}\`（${catLabel}） ｜ **适用媒介**：\`${media}\`
${Object.entries(DRAFT_FIELDS).map(([key, hint]) => `- **${key}**：${hint}`).join('\n')}
`;
  fs.writeFileSync(dst, tpl, {flag: 'wx'});
  console.log(`[New Atom OK] 已创建 atoms/${nextId}.md（填写后请运行 node tools/corpus.mjs build 校验并刷新双目录）`);
}

const cmd = process.argv[2] || 'lint';
if (cmd === 'lint' || cmd === 'build') runBuild(cmd === 'build');
else if (cmd === 'new') runNew(process.argv);
else {
  console.error(`未知命令: ${cmd} (支持: lint | build | new)`);
  process.exit(1);
}
