import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {SectionSpec} from '../src/config/sections.manifest';
import {fileSha256, walkFilesSorted} from './env_probe.mjs';
import {mediaInputs} from './media_inputs';

const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const config = ['package.json', 'package-lock.json', 'tsconfig.json', 'remotion.config.ts'];
const registry = 'src/scenes/registry.ts';
const cacheVersion = '3.2.2-r1';
const manifest = 'src/config/sections.manifest.ts';
const hosts = new Set(['src/Root.tsx', 'src/MainPV.tsx']);
const data = new Set(['src/data/audio.envelopes.json', 'src/data/timeline.grid.json']);
const slash = (name: string) => name.replace(/\\/g, '/');
const isCode = (name: string) => /\.[cm]?[jt]sx?$/i.test(name);

// 只有标准表中的独立默认导入能拆开。其余写法沿整张登记表追踪，仍可照常渲染。
function splitRegistry(ast: ts.SourceFile) {
  const imports = new Map<string, ts.ImportDeclaration>();
  const table = new Map<string, string>();
  const separate = new Set<ts.Statement>();
  for (const stmt of ast.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.name && !stmt.importClause.namedBindings)
      imports.set(stmt.importClause.name.text, stmt);
  }
  const stmt = ast.statements.find((s): s is ts.VariableStatement =>
    ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 &&
    s.declarationList.declarations[0].name.getText(ast) === 'SCENE_REGISTRY');
  const init = stmt?.declarationList.declarations[0].initializer;
  if (!stmt || !init || !ts.isObjectLiteralExpression(init)) return;
  separate.add(stmt);
  for (const entry of init.properties) {
    if (!ts.isPropertyAssignment(entry) || !ts.isStringLiteralLike(entry.name) || !ts.isIdentifier(entry.initializer)) return;
    const id = entry.name.text;
    const imp = imports.get(entry.initializer.text);
    if (!imp || !ts.isStringLiteral(imp.moduleSpecifier) || table.has(id)) return;
    const spec = imp.moduleSpecifier.text;
    if (spec !== './' + id && spec !== './' + id + '/index') return;
    table.set(id, spec);
    separate.add(imp);
  }
  const rest = ast.statements.filter(s => !separate.has(s));
  // 自定义表外逻辑可能读取其它段，只有原生查表函数可按当前段拆分。
  const runtime = rest.filter(s => !ts.isImportDeclaration(s) && !ts.isExportDeclaration(s));
  if (runtime.length !== 1 || !ts.isFunctionDeclaration(runtime[0]) ||
    runtime[0].name?.text !== 'resolveSceneComponent' ||
    runtime[0].getText(ast).match(/\bSCENE_REGISTRY\b/g)?.length !== 1 ||
    !/SCENE_REGISTRY\s*\[\s*sceneId\s*\]/.test(runtime[0].getText(ast))) return;
  return {table, separate, host: hash(rest.map(s => s.getText(ast)))};
}

export function collectInputs(root: string) {
  const absolute = (f: string) => path.join(root, f);
  const list = (dir: string) => walkFilesSorted(absolute(dir)).map(f => slash(path.relative(root, f)));
  const setup = config.filter(f => fs.existsSync(absolute(f)));
  const sources = list('src');
  const present = new Set(sources);
  const media = mediaInputs(root, list('public'));
  const compiler = setup.includes('tsconfig.json') ? ts.readConfigFile(absolute('tsconfig.json'), ts.sys.readFile).config?.compilerOptions : undefined;
  const aliases = compiler?.paths || compiler?.baseUrl
    ? ts.convertCompilerOptionsFromJson(compiler, root).options : undefined;
  // 目录枚举不读文件内容。只为请求的画面求摘要，确认需要打包后才计算完整快照。
  const checksums = new Map<string, string>();
  function signature(file: string) {
    if (!checksums.has(file)) checksums.set(file, fileSha256(absolute(file)));
    return checksums.get(file)!;
  }
  const digest = (files: Iterable<string>) => hash([...files].sort().map(f => [f, signature(f)]));
  let bundle: string | undefined;
  let bindings: ReturnType<typeof splitRegistry>;
  let customRegistry = false;
  const effects = new Set<string>();
  const previews = new Set<string>();
  const modules = new Map<string, ReturnType<typeof readModule>>();
  function resolve(file: string, spec: string) {
    const local = spec.startsWith('.') || spec.startsWith('src/');
    if (!local) {
      if (!aliases) return [];
      const found = ts.resolveModuleName(spec, absolute(file), aliases, ts.sys).resolvedModule;
      if (!found || found.isExternalLibraryImport) return [];
      const name = slash(path.relative(root, found.resolvedFileName));
      return present.has(name) ? [name] : [];
    }
    const base = path.posix.normalize(spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : spec);
    const stem = base.replace(/\.[cm]?jsx?$/i, '');
    const names = [base];
    for (const ext of ['.ts','.tsx','.web.js','.js','.jsx','.mjs','.mts','.cjs','.cts','.json']) {
      names.push(stem + ext, stem + '/index' + ext);
    }
    return names.filter(f => present.has(f));
  }

  function readModule(file: string) {
    const children = new Set<string>();
    let unknown = false;
    // 画面指纹与语法树取自同一份内容，防止并发写镜时解析的是旧代码、记录的是新摘要。
    const bytes = !data.has(file) && (isCode(file) || /\.(css|json)$/i.test(file))
      ? fs.readFileSync(absolute(file)) : undefined;
    if (bytes) checksums.set(file, crypto.createHash('sha256').update(bytes).digest('hex'));
    const content = bytes?.toString('utf8') ?? '';
    const ast = isCode(file) ? ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true) : undefined;
    if (ast && file === registry) bindings = splitRegistry(ast);
    const link = (spec: string, global = false) => {
      const paths = resolve(file, spec);
      if (!paths.length && (spec.startsWith('.') || spec.startsWith('src/'))) unknown = true;
      for (const target of paths) {
        if (target === registry && !hosts.has(file)) customRegistry = true;
        if (file === 'src/Root.tsx' && target === 'src/scenes/00-animatic/AnimaticFull.tsx') {
          previews.add(target);
          continue;
        }
        if (target === manifest && (hosts.has(file) || file.startsWith('src/scenes/00-animatic/'))) continue;
        children.add(target);
        if (global || /\.css$/i.test(target)) effects.add(target);
      }
    };
    // webpack 也会沿样式表和 import.meta.url 查找 src 内的文件。
    const resource = (name: string) => {
      if (/^(?:data:|blob:|https?:|#)/i.test(name)) return;
      const target = name.split(/[?#]/, 1)[0];
      if (!target || target.startsWith('/') || target.includes('\\')) unknown = true;
      else link('./' + target);
    };
    if (/\.css$/i.test(file)) {
      const css = content.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const match of css.matchAll(/(?:@import\s+(?!url\s*\()|url\s*\(\s*)(?:"([^"]*)"|'([^']*)'|([^'"\s);]+))?/gi))
        resource(match[1] ?? match[2] ?? match[3] ?? '');
      if (/image-set\s*\(|\\/i.test(css)) unknown = true;
    }
    function visit(n: ts.Node) {
      if (ts.isExpressionStatement(n) && ts.isSourceFile(n.parent) &&
          !ts.isStringLiteralLike(n.expression)) effects.add(file);
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
        if (file === registry && bindings?.separate.has(n)) return;
        if (ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly) return;
        const items = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : undefined;
        if (ts.isImportDeclaration(n) && !n.importClause?.name && items && ts.isNamedImports(items) &&
            items.elements.length > 0 && items.elements.every(x => x.isTypeOnly)) return;
        if (n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier))
          link(n.moduleSpecifier.text, ts.isImportDeclaration(n) && !n.importClause);
        return;
      }
      if (ts.isNewExpression(n) && n.expression.getText(ast) === 'URL' &&
          n.arguments?.[1]?.getText(ast) === 'import.meta.url') {
        if (ts.isStringLiteralLike(n.arguments[0])) resource(n.arguments[0].text);
        else unknown = true;
      }
      if (ts.isCallExpression(n) && ['import','require','require.context'].includes(n.expression.getText(ast))) {
        if (n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && n.expression.getText(ast) !== 'require.context')
          link(n.arguments[0].text);
        else unknown = true;
      }
      ts.forEachChild(n, visit);
    }
    if (ast) visit(ast);
    return {children, unknown, assets: media.scan(file, content, ast)};
  }

  function closure(seed: Iterable<string>) {
    const files = new Set(seed);
    for (const file of files) {
      if (!modules.has(file)) modules.set(file, readModule(file));
      for (const imported of modules.get(file)!.children) files.add(imported);
    }
    return files;
  }
  // 顶层副作用和全局样式即便由兄弟段引入也会执行。扫描引用，不对其素材提前求摘要。
  let graph: {common: Set<string>; scenes: Map<string, string[]>} | undefined;
  function project() {
    const common = closure(['src/index.ts', registry, ...data].filter(f => present.has(f)));
    closure(previews);
    const scenes = new Map<string, string[]>();
    for (const [id, spec] of bindings?.table ?? []) {
      const paths = resolve(registry, spec);
      scenes.set(id, paths);
      closure(paths);
    }
    if (customRegistry) for (const group of scenes.values()) for (const f of group) common.add(f);
    return {common: closure([...common, ...effects]), scenes};
  }

  const sectionInfo = (sec: SectionSpec, profile: string) => {
    const {common, scenes} = graph ??= project();
    const entry = scenes.get(sec.id) ?? [];
    const files = closure([...common, ...entry]);
    const uncertain = [...files].some(f => modules.get(f)!.unknown) ||
      (scenes.has(sec.id) && !entry.length) || !present.has('src/index.ts') || !present.has(registry);
    const selected = uncertain ? media.all : media.select([...files].map(f => modules.get(f)!.assets));
    const code = uncertain ? sources : [...files].filter(f => f !== registry || !bindings);
    const parts = {
      '档位或时段': hash([profile, sec.id, sec.startFrame, sec.durationInFrames,
        process.env.REMOTION_GL, process.env.REMOTION_SOFTWARE_COMPOSITE]),
      '工程配置': digest(setup),
      '镜头或依赖代码': hash([bindings?.host, entry, digest(code.filter(f => !data.has(f)))]),
      '时间轴或包络': digest(code.filter(f => data.has(f))),
      '引用素材': digest(selected),
    };
    return {key: hash([cacheVersion, parts]).slice(0, 24), parts};
  };
  return {
    get bundleKey() {
      return bundle ??= hash([cacheVersion, ...[...setup, ...sources, ...media.all].map(f => [f, signature(f)])]);
    },
    sectionInfo,
    sectionKey: (sec: SectionSpec, profile: string) => sectionInfo(sec, profile).key,
  };
}

