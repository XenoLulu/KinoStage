import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {resolvePlateAssetPath} from '../src/core/plates/MotionPlate';

type Media = {paths: Set<string>; names: Set<string>; dirs: Set<string>; all: boolean};
const plate = 'src/core/plates/MotionPlate.tsx';
const model = 'src/core/stage3d/GlbActor.tsx';
const unknown = '\0';
// SVG 内部的滤镜、遮罩和渐变只依赖当前文件，不能因此把所有外部素材都带进来。
const externalUrl = (s: string) => /url\s*\(/i.test(s.replace(/url\s*\(\s*(['"]?)#[^\s()'"]*\1\s*\)/gi, ''));

// 只求可证明的字符串候选，不执行工程代码。分支过多或无法解出时放宽检查范围。
function expressions(ast: ts.SourceFile) {
  const values = new Map<string, ts.Expression | undefined>();
  const helpers = new Set(['staticFile']);
  const used = new Set<ts.Node>();
  const forwarded = new Set<string>();
  const tags = new Set(['Img','img','Audio','audio','Video','video','OffthreadVideo','MotionPlate','GlbActor','source','image']);
  function bind(n: ts.Node) {
    if (ts.isImportSpecifier(n) && n.propertyName) {
      if (n.propertyName.text === 'staticFile') helpers.add(n.name.text);
      if (tags.has(n.propertyName.text)) tags.add(n.name.text);
    }
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) {
      const key = n.name.text;
      values.set(key, !values.has(key) && ts.isVariableDeclaration(n) && ts.isVariableDeclarationList(n.parent)
        && (n.parent.flags & ts.NodeFlags.Const) ? n.initializer : undefined);
    }
    ts.forEachChild(n, bind);
  }
  bind(ast);
  function combine(a: string[], b: string[], separator = '') {
    if (a.length * b.length > 128 || a.some(x => x.length > 4096) || b.some(x => x.length > 4096)) return [unknown];
    return a.flatMap(x => b.map(y => x + separator + y));
  }
  const resolving = new Set<ts.Node>();
  const known = new Map<ts.Node, string[]>();
  const isHelper = (n: ts.Expression) => ts.isIdentifier(n) ? helpers.has(n.text) :
    ts.isPropertyAccessExpression(n) && n.name.text === 'staticFile';
  function parse(n: ts.Expression): string[] {
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) {
      return [n.text];
    }
    if (ts.isIdentifier(n)) {
      // 本文件内直接转交给路径表达式的解构参数，其调用点不必再按同名文件扩散。
      const fn = ts.findAncestor(n, a => ts.isFunctionLike(a));
      if (fn && (ts.isArrowFunction(fn) || ts.isFunctionDeclaration(fn))) {
        const owner = ts.isVariableDeclaration(fn.parent) ? fn.parent.name : fn.name;
        const props = fn.parameters[0]?.name;
        if (owner && ts.isIdentifier(owner) && props && ts.isObjectBindingPattern(props)) {
          for (const el of props.elements) if (ts.isIdentifier(el.name) && el.name.text === n.text)
            forwarded.add(owner.text + '.' + (el.propertyName?.getText(ast) ?? n.text));
        }
      }
      return read(values.get(n.text));
    }
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) ||
        ts.isNonNullExpression(n)) return read(n.expression);
    if (ts.isConditionalExpression(n)) return [...new Set([...read(n.whenTrue), ...read(n.whenFalse)])];
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      // 数字相加不能按字符串拼接推断，静态前缀之后的未知运算退回目录。
      if (!ts.isStringLiteralLike(n.left) && !ts.isStringLiteralLike(n.right) && !ts.isBinaryExpression(n.left)) return [unknown];
      return combine(read(n.left), read(n.right));
    }
    if (ts.isTemplateExpression(n))
      return n.templateSpans.reduce((acc, span) => combine(acc, read(span.expression)).map(v => v + span.literal.text), [n.head.text]);
    if (ts.isCallExpression(n)) {
      const target = n.expression;
      if (isHelper(target)) return read(n.arguments[0]);
      if (ts.isPropertyAccessExpression(target) && target.name.text === 'join' &&
          ts.isArrayLiteralExpression(target.expression) && target.expression.elements.length && n.arguments.length && ts.isStringLiteralLike(n.arguments[0])) {
        const sep = n.arguments[0].text;
        return target.expression.elements.map(el => read(el)).reduce((a,b) => combine(a,b,sep));
      }
    }
    return [unknown];
  }
  function read(n?: ts.Expression): string[] {
    if (!n || resolving.has(n)) return [unknown];
    used.add(n);
    if (!known.has(n)) {
      resolving.add(n);
      const result = parse(n);
      known.set(n, result.length <= 128 ? result : [unknown]);
      resolving.delete(n);
    }
    return known.get(n)!;
  }
  return {read, used, isHelper, tags, forwarded};
}

function scan(file: string, content: string, ast?: ts.SourceFile): Media {
  const m: Media = {paths: new Set(), names: new Set(), dirs: new Set(), all: false};
  const remember = (value: string) => {
    const name = path.posix.basename(value.split(/[?#]/, 1)[0].replace(/\\/g, '/'));
    if (name.includes('.')) m.names.add(name.toLowerCase());
  };
  if (!ast) {
    if (file.endsWith('.json') && content) {
      try {
        JSON.parse(content, (_, value) => {
          if (typeof value === 'string') remember(value);
          return value;
        });
      } catch { m.all = true; }
    } else if (!/\.(?:json|css|png|jpe?g|webp|gif|bmp|webm|mp4|mov|mp3|m4a|wav|aac|woff2?|otf|ttf|eot)$/i.test(file)) m.all = true;
    return m;
  }
  const {read, used, isHelper, tags, forwarded} = expressions(ast);
  const literals: ts.StringLiteralLike[] = [];
  const templates: ts.TemplateExpression[] = [];
  function add(value: string) {
    if (!value || /^(?:data|blob):/i.test(value)) return;
    const clean = value.split(/[?#]/, 1)[0].replace(/\\/g, '/').replace(/^\/+/, '').replace(/^public\//, '');
    if (clean.includes(unknown)) {
      const prefix = clean.split(unknown)[0];
      const dir = prefix.slice(0, prefix.lastIndexOf('/') + 1);
      if (dir && !clean.includes('..')) m.dirs.add('public/' + path.posix.normalize(dir));
      else m.all = true;
    } else if (clean) m.paths.add('public/' + path.posix.normalize(clean));
  }
  const track = (n?: ts.Expression) => read(n).forEach(add);
  const nativePlate = file === plate;
  const nativeModel = file === model;
  function jsx(n: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    const attrs = n.attributes.properties;
    const tag = n.tagName.getText(ast).split('.').pop()!;
    for (const a of attrs) {
      if (ts.isJsxSpreadAttribute(a)) {
        if (!nativePlate && (tags.has(tag) || /^[A-Z]/.test(tag)
            || attrs.some(p => ts.isJsxAttribute(p) && /^(src|plateFile|modelFile)$/.test(p.name.getText(ast))))) m.all = true;
        continue;
      }
      const attr = a.name.getText(ast);
      const arg = a.initializer && ts.isJsxExpression(a.initializer) ? a.initializer.expression : a.initializer;
      if (attr === 'plateFile') {
        const d = attrs.find(p => ts.isJsxAttribute(p) && p.name.getText(ast) === 'assetDir');
        const init = d && ts.isJsxAttribute(d) ? d.initializer : undefined;
        const dirs = d ? read(init && ts.isJsxExpression(init) ? init.expression : init) : [undefined];
        for (const name of read(arg)) for (const dir of dirs) {
          if (name.includes(unknown) && dir === undefined && !name.split(unknown)[0].includes('/')) m.all = true;
          else add(resolvePlateAssetPath(name, dir) ?? '');
        }
      } else if (attr === 'modelFile') {
        for (const name of read(arg)) {
          if (name.includes(unknown)) m.all = true;
          else add(resolvePlateAssetPath(name, name.includes('/') ? undefined : 'models') ?? '');
        }
      } else if (attr === 'srcSet' || attr === 'srcset') m.all = true;
      else if (/^(src|href|xlinkHref|poster)$/.test(attr)) {
        if (arg && ts.isCallExpression(arg) && isHelper(arg.expression)) continue;
        track(arg);
      }
    }
  }

  function visit(n: ts.Node) {
    if (ts.isImportDeclaration(n)) {
      const imports = n.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports) && imports.elements.some(el =>
        el.propertyName && ['getStaticFiles','useGLTF','useTexture','useAudioData','useLoader'].includes(el.propertyName.text))) m.all = true;
      return;
    }
    if (ts.isCallExpression(n)) {
      const call = n.expression.getText(ast);
      const name = call.split('.').pop()!;
      const arg = n.arguments[0];
      if ((file === 'src/Root.tsx' && name === 'some' &&
            n.getText(ast).replace(/\s/g, '') === "getStaticFiles().some((f)=>f.name==='audio/master.wav')") ||
          (nativePlate && n.getText(ast) === 'staticFile(assetPath)') ||
          (nativeModel && n.getText(ast) === 'useGLTF(staticFile(resolveModelAssetPath(modelFile)))') ||
          (file === 'src/core/typography/FontGate.tsx' && call === 'staticFile' &&
            arg && ts.isTemplateExpression(arg) && arg.head.text === 'assets/fonts/')) return;
      if (isHelper(n.expression)) {
        // 分段始终以 withMasterAudio=false 进入，只有宿主的这两处静音音轨不参与画面。
        if (file === 'src/core/stage/StageShell.tsx' && arg && ts.isStringLiteralLike(arg) &&
            arg.text === 'audio/master.wav' && ts.isJsxExpression(n.parent) &&
            ts.isJsxAttribute(n.parent.parent) && ts.isJsxSelfClosingElement(n.parent.parent.parent.parent) &&
            n.parent.parent.parent.parent.tagName.getText(ast) === 'Audio') return;
        track(arg);
      } else if (arg && ['fetch','useTexture','useGLTF','load','loadAsync','useAudioData'].includes(name)) track(arg);
      else if (name === 'useLoader') track(n.arguments[1]);
      else if (name === 'getStaticFiles') m.all = true;
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) jsx(n);
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) &&
        ['staticFile','getStaticFiles','useTexture','useGLTF'].includes(n.argumentExpression.text)) m.all = true;
    if (ts.isShorthandPropertyAssignment(n) && ['src','href'].includes(n.name.text)) track(n.name);
    if (ts.isPropertyAssignment(n) && /^(?:src|href|plateFile|modelFile)$/.test(n.name.getText(ast).replace(/['"]/g,'')))
      track(n.initializer);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'src') track(n.right);
    if (ts.isNewExpression(n) && n.expression.getText(ast) === 'URL' &&
        n.arguments?.[1]?.getText(ast) !== 'import.meta.url') track(n.arguments?.[0]);
    if (ts.isIdentifier(n) && (isHelper(n) || ['getStaticFiles','useGLTF','useTexture','useLoader'].includes(n.text))
        && !(ts.isCallExpression(n.parent) && n.parent.expression === n)
        && !(ts.isPropertyAccessExpression(n.parent) && ts.isCallExpression(n.parent.parent))) m.all = true;
    // 工厂函数、属性转发及解构并不一定出现 JSX 节点。
    if (!nativeModel && !nativePlate && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) &&
        ['plateFile','modelFile'].includes(n.text) && !ts.isJsxAttribute(n.parent)) m.all = true;
    if (ts.isStringLiteralLike(n)) literals.push(n);
    if (ts.isTemplateExpression(n) && !nativePlate && !nativeModel &&
        [n.head.text, ...n.templateSpans.map(s => s.literal.text)].some(part => /(?:assets|public)\//.test(part))) templates.push(n);
    if (ts.isTemplateExpression(n) && externalUrl(n.getText(ast)) &&
        !file.endsWith('/FontGate.tsx') && !n.templateSpans.every(s =>
          ts.isCallExpression(s.expression) && isHelper(s.expression.expression))) m.all = true;
    ts.forEachChild(n, visit);
  }
  visit(ast);
  // 自定义组件的纹理、背景等属性没有固定名称，补查未交给已知加载器的路径。
  for (const n of templates) if (!used.has(n)) track(n);
  // 已经精确解析过的路径不再按文件名扩散，同名候选只用于未知参数。
  for (const n of literals) if (!used.has(n)) {
    const attr = ts.isJsxExpression(n.parent) ? n.parent.parent : n.parent;
    if (ts.isJsxAttribute(attr) && (ts.isJsxOpeningElement(attr.parent.parent) || ts.isJsxSelfClosingElement(attr.parent.parent)) &&
        forwarded.has(attr.parent.parent.tagName.getText(ast) + '.' + attr.name.getText(ast)) && !n.text.includes('..')) continue;
    if (externalUrl(n.text)) m.all = true;
    else if (/^\/?(assets|public)(?:\/|$)/.test(n.text)) {
      let expr: ts.Expression = n;
      if (ts.isArrayLiteralExpression(n.parent)) {
        const access = n.parent.parent;
        if (ts.isPropertyAccessExpression(access) && access.name.text === 'join' &&
            ts.isCallExpression(access.parent)) expr = access.parent;
        else { m.all = true; continue; }
      }
      while (ts.isBinaryExpression(expr.parent) && expr.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
        expr = expr.parent;
      track(expr);
    } else if (/(assets|public)\//.test(n.text)) m.all = true;
    else remember(n.text);
  }
  return m;
}

// GLB 的第一块 JSON 记录了外链贴图和缓冲区。只读这一块，保留大型内嵌模型的增量渲染。
function hasDependencies(file: string) {
  if (/\.(gltf|css)$/i.test(file)) return true;
  if (/\.svg$/i.test(file)) {
    const svg = fs.readFileSync(file, 'utf8').replace(/\bhref\s*=\s*(["'])#[^'"]*\1/gi, '');
    return externalUrl(svg) || /href|@import|<script|<foreignObject|<!ENTITY/i.test(svg);
  }
  if (!/\.glb$/i.test(file)) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head) !== 20 || head.toString('ascii', 0, 4) !== 'glTF' ||
        head.toString('ascii', 16) !== 'JSON' || head.readUInt32LE(12) > fs.fstatSync(fd).size - 20) return true;
    const json = Buffer.alloc(head.readUInt32LE(12));
    if (fs.readSync(fd, json) !== json.length) return true;
    const data = JSON.parse(json.toString('utf8'));
    return [...(data.buffers ?? []), ...(data.images ?? [])].some(x => x.uri && !x.uri.startsWith('data:'));
  } catch { return true; }
  finally { fs.closeSync(fd); }
}

export function mediaInputs(root: string, all: string[]) {
  const files = new Set(all);
  const external = new Map<string, boolean>();
  const fonts: string[] = [];
  const names = new Map<string, string[]>();
  for (const file of all) {
    if (file.startsWith('public/assets/fonts/')) fonts.push(file);
    const key = path.posix.basename(file).toLowerCase();
    if (!names.has(key)) names.set(key, []);
    names.get(key)!.push(file);
  }
  function select(groups: Media[]) {
    const refs = new Set(fonts);
    for (const g of groups) {
      if (g.all) return all;
      for (const f of g.paths) refs.add(f);
      for (const key of g.names) for (const file of names.get(key) ?? []) refs.add(file);
      for (const prefix of g.dirs) {
        const matches = all.filter(file => file.startsWith(prefix));
        if (!matches.length) return all;
        for (const file of matches) refs.add(file);
      }
    }
    for (const f of refs) {
      if (!files.has(f)) return all;
      if (!external.has(f)) external.set(f, hasDependencies(path.join(root, f)));
      if (external.get(f)) return all;
    }
    return refs;
  }
  return {scan, all, select};
}
