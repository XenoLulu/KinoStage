/**
 * scripts/font_cmap.mjs — 纯 Node 零外部依赖 OpenType/TrueType cmap 局部切片解析器 (v3.2.0)
 *
 * 严格约束：
 * 1. 仅使用 node:fs 与 node:zlib，100% 纯同步（严禁顶层 await，严禁建同名 .mts）；
 * 2. 通过 fs.openSync / fs.readSync 仅读文件头与 cmap 表切片（通常 10–150KB），绝不将 20MB 中文字库整文件读入内存；
 * 3. 支持 TTF / OTF / TTC（取 subfont 0 对齐 Chromium FontFace）/ WOFF 1.0（zlib 解压 cmap）/ WOFF 2.0（魔数校验 + 优雅放行）；
 * 4. 精确支持 Format 12 / Format 4（完整计算 idRangeOffset 并排除 glyphId === 0 .notdef）/ Format 0 O(log N) 查询。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const MIN_FONT_BYTES = 1024;
const MAX_CMAP_BYTES = 32 * 1024 * 1024;

function readExact(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function readTag(buf, offset) {
  return buf.toString('ascii', offset, offset + 4);
}

function parseSfntCmapAndMaxp(fd, fileSize, sfntOffset) {
  if (sfntOffset < 0 || sfntOffset + 12 > fileSize) {
    return {error: 'SFNT 表头越界或文件截断'};
  }
  const header = readExact(fd, 12, sfntOffset);
  if (header.length < 12) return {error: 'SFNT 表头读取不完整'};

  const sfntMagic = header.readUInt32BE(0);
  const sfntTag = readTag(header, 0);
  const validSfnt =
    sfntMagic === 0x00010000 ||
    sfntTag === 'OTTO' ||
    sfntTag === 'true' ||
    sfntTag === 'typ1';
  if (!validSfnt) {
    return {error: `非法 SFNT 版本标识 (0x${sfntMagic.toString(16).padStart(8, '0')})`};
  }

  const numTables = header.readUInt16BE(4);
  if (numTables < 1 || numTables > 256) {
    return {error: `非法 SFNT 表数量 (${numTables})`};
  }

  const dirLen = numTables * 16;
  if (sfntOffset + 12 + dirLen > fileSize) {
    return {error: 'SFNT Table Directory 越界或文件截断'};
  }
  const dirBuf = readExact(fd, dirLen, sfntOffset + 12);

  let cmapRec = null;
  let maxpRec = null;
  for (let i = 0; i < numTables; i++) {
    const base = i * 16;
    const tag = readTag(dirBuf, base);
    const offset = dirBuf.readUInt32BE(base + 8);
    const length = dirBuf.readUInt32BE(base + 12);
    if (tag === 'cmap') cmapRec = {offset, length};
    else if (tag === 'maxp') maxpRec = {offset, length};
  }

  let maxpNumGlyphs = null;
  if (maxpRec && maxpRec.length >= 6 && maxpRec.offset + 6 <= fileSize) {
    const maxpHead = readExact(fd, 6, maxpRec.offset);
    if (maxpHead.length >= 6) {
      maxpNumGlyphs = maxpHead.readUInt16BE(4);
    }
  }

  if (!cmapRec) return {error: '字体缺少必需的 cmap 字符映射表'};
  if (
    cmapRec.length < 4 ||
    cmapRec.length > MAX_CMAP_BYTES ||
    cmapRec.offset + cmapRec.length > fileSize
  ) {
    return {error: `cmap 表偏移/长度非法 (offset=${cmapRec.offset}, length=${cmapRec.length})`};
  }

  const cmapBuf = readExact(fd, cmapRec.length, cmapRec.offset);
  if (cmapBuf.length < cmapRec.length) {
    return {error: 'cmap 表数据被截断'};
  }

  return {cmapBuf, maxpNumGlyphs, error: null};
}

function parseWoff1CmapAndMaxp(fd, fileSize) {
  if (fileSize < 44) return {error: 'WOFF 1.0 文件头截断'};
  const header = readExact(fd, 44, 0);
  const flavor = header.readUInt32BE(4);
  const flavorTag = readTag(header, 4);
  if (flavor !== 0x00010000 && flavorTag !== 'OTTO' && flavorTag !== 'true') {
    return {error: `WOFF 1.0 内层 flavor 非法 (0x${flavor.toString(16)})`};
  }

  const numTables = header.readUInt16BE(12);
  if (numTables < 1 || numTables > 256) {
    return {error: `WOFF 1.0 表数量非法 (${numTables})`};
  }

  const dirLen = numTables * 20;
  if (44 + dirLen > fileSize) return {error: 'WOFF 1.0 Table Directory 截断'};
  const dirBuf = readExact(fd, dirLen, 44);

  let cmapRec = null;
  let maxpRec = null;
  for (let i = 0; i < numTables; i++) {
    const base = i * 20;
    const tag = readTag(dirBuf, base);
    const offset = dirBuf.readUInt32BE(base + 4);
    const compLength = dirBuf.readUInt32BE(base + 8);
    const origLength = dirBuf.readUInt32BE(base + 12);
    if (tag === 'cmap') cmapRec = {offset, compLength, origLength};
    else if (tag === 'maxp') maxpRec = {offset, compLength, origLength};
  }

  const decodeWoffTable = (rec) => {
    if (
      rec.compLength === 0 ||
      rec.origLength > MAX_CMAP_BYTES ||
      rec.offset + rec.compLength > fileSize
    ) {
      throw new Error('WOFF 表范围越界');
    }
    const raw = readExact(fd, rec.compLength, rec.offset);
    if (raw.length < rec.compLength) throw new Error('WOFF 表数据截断');
    if (rec.compLength < rec.origLength) {
      return zlib.inflateSync(raw);
    }
    return raw;
  };

  let maxpNumGlyphs = null;
  if (maxpRec) {
    try {
      const maxpBuf = decodeWoffTable(maxpRec);
      if (maxpBuf.length >= 6) maxpNumGlyphs = maxpBuf.readUInt16BE(4);
    } catch {
      // maxp 辅助信息失败不影响 cmap 解析
    }
  }

  if (!cmapRec) return {error: 'WOFF 1.0 缺少 cmap 表'};
  try {
    const cmapBuf = decodeWoffTable(cmapRec);
    return {cmapBuf, maxpNumGlyphs, error: null};
  } catch (err) {
    return {
      error: `WOFF 1.0 cmap 解压失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function buildCmapLookup(cmapBuf) {
  if (cmapBuf.length < 4) {
    return {error: 'cmap 表头不足 4 字节'};
  }
  const numSubtables = cmapBuf.readUInt16BE(2);
  if (4 + numSubtables * 8 > cmapBuf.length) {
    return {error: 'cmap 子表目录截断'};
  }

  const subtables = [];
  for (let i = 0; i < numSubtables; i++) {
    const recOff = 4 + i * 8;
    const platformID = cmapBuf.readUInt16BE(recOff);
    const encodingID = cmapBuf.readUInt16BE(recOff + 2);
    const subOff = cmapBuf.readUInt32BE(recOff + 4);
    if (subOff + 4 > cmapBuf.length) continue;
    const format = cmapBuf.readUInt16BE(subOff);
    subtables.push({platformID, encodingID, subOff, format});
  }

  const pickBest = (fmt, preferredPairs) => {
    for (const [pid, eid] of preferredPairs) {
      const hit = subtables.find(
        (s) => s.format === fmt && s.platformID === pid && s.encodingID === eid
      );
      if (hit) return hit;
    }
    return subtables.find((s) => s.format === fmt) ?? null;
  };

  const f12 = pickBest(12, [
    [3, 10],
    [0, 4],
    [0, 6],
  ]);
  const f4 = pickBest(4, [
    [3, 1],
    [0, 3],
    [0, 4],
    [0, 1],
  ]);
  const f0 = pickBest(0, [[1, 0]]);

  let f12Info = null;
  if (f12 && f12.subOff + 16 <= cmapBuf.length) {
    const numGroups = cmapBuf.readUInt32BE(f12.subOff + 12);
    const groupsOff = f12.subOff + 16;
    if (groupsOff + numGroups * 12 <= cmapBuf.length) {
      f12Info = {groupsOff, numGroups};
    }
  }

  let f4Info = null;
  if (f4 && f4.subOff + 14 <= cmapBuf.length) {
    const segCountX2 = cmapBuf.readUInt16BE(f4.subOff + 6);
    const segCount = segCountX2 >>> 1;
    const endCodesOff = f4.subOff + 14;
    const startCodesOff = endCodesOff + segCountX2 + 2;
    const idDeltasOff = startCodesOff + segCountX2;
    const idRangeOffsetsOff = idDeltasOff + segCountX2;
    if (segCount > 0 && idRangeOffsetsOff + segCountX2 <= cmapBuf.length) {
      f4Info = {
        segCount,
        endCodesOff,
        startCodesOff,
        idDeltasOff,
        idRangeOffsetsOff,
      };
    }
  }

  let f0Info = null;
  if (f0 && f0.subOff + 262 <= cmapBuf.length) {
    f0Info = {glyphArrayOff: f0.subOff + 6};
  }

  if (!f12Info && !f4Info && !f0Info) {
    return {error: '未找到可解析的 Unicode cmap 子表 (Format 12 / 4 / 0)'};
  }

  const lookupFormat12 = (cp) => {
    if (!f12Info || f12Info.numGroups === 0) return false;
    let lo = 0;
    let hi = f12Info.numGroups - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const base = f12Info.groupsOff + mid * 12;
      const start = cmapBuf.readUInt32BE(base);
      const end = cmapBuf.readUInt32BE(base + 4);
      if (cp < start) {
        hi = mid - 1;
      } else if (cp > end) {
        lo = mid + 1;
      } else {
        const startGlyph = cmapBuf.readUInt32BE(base + 8);
        return startGlyph + (cp - start) !== 0;
      }
    }
    return false;
  };

  const lookupFormat4 = (cp) => {
    if (!f4Info || cp < 0 || cp > 0xffff) return false;
    let lo = 0;
    let hi = f4Info.segCount - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const endCode = cmapBuf.readUInt16BE(f4Info.endCodesOff + mid * 2);
      if (cp <= endCode) {
        found = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (found < 0) return false;
    const startCode = cmapBuf.readUInt16BE(f4Info.startCodesOff + found * 2);
    if (cp < startCode) return false;
    const idDelta = cmapBuf.readInt16BE(f4Info.idDeltasOff + found * 2);
    const rangeOffsetPos = f4Info.idRangeOffsetsOff + found * 2;
    const rangeOffset = cmapBuf.readUInt16BE(rangeOffsetPos);
    if (rangeOffset === 0) {
      return ((cp + idDelta) & 0xffff) !== 0;
    }
    const glyphPos = rangeOffsetPos + rangeOffset + (cp - startCode) * 2;
    if (glyphPos + 2 > cmapBuf.length) return false;
    const rawGlyph = cmapBuf.readUInt16BE(glyphPos);
    if (rawGlyph === 0) return false;
    return ((rawGlyph + idDelta) & 0xffff) !== 0;
  };

  const lookupFormat0 = (cp) => {
    if (!f0Info || cp < 0 || cp > 255) return false;
    return cmapBuf[f0Info.glyphArrayOff + cp] !== 0;
  };

  let mappedGlyphCount = 0;
  if (f12Info) {
    for (let i = 0; i < f12Info.numGroups; i++) {
      const base = f12Info.groupsOff + i * 12;
      const start = cmapBuf.readUInt32BE(base);
      const end = cmapBuf.readUInt32BE(base + 4);
      const startGlyph = cmapBuf.readUInt32BE(base + 8);
      if (end < start) continue;
      const span = end - start + 1;
      mappedGlyphCount += startGlyph === 0 ? Math.max(0, span - 1) : span;
    }
  } else if (f4Info) {
    for (let i = 0; i < f4Info.segCount; i++) {
      const endCode = cmapBuf.readUInt16BE(f4Info.endCodesOff + i * 2);
      const startCode = cmapBuf.readUInt16BE(f4Info.startCodesOff + i * 2);
      if (startCode === 0xffff && endCode === 0xffff) continue;
      if (endCode < startCode) continue;
      const idDelta = cmapBuf.readInt16BE(f4Info.idDeltasOff + i * 2);
      const rangeOffsetPos = f4Info.idRangeOffsetsOff + i * 2;
      const rangeOffset = cmapBuf.readUInt16BE(rangeOffsetPos);
      if (rangeOffset === 0) {
        const span = endCode - startCode + 1;
        // 若段内恰好存在某个 cp 使 (cp + idDelta) & 0xFFFF === 0，减去该 1 个 .notdef 槽位
        const zeroCp = (-idDelta) & 0xffff;
        const hitsZero = zeroCp >= startCode && zeroCp <= endCode;
        mappedGlyphCount += hitsZero ? Math.max(0, span - 1) : span;
      } else {
        for (let cp = startCode; cp <= endCode; cp++) {
          const glyphPos = rangeOffsetPos + rangeOffset + (cp - startCode) * 2;
          if (glyphPos + 2 > cmapBuf.length) break;
          const rawGlyph = cmapBuf.readUInt16BE(glyphPos);
          if (rawGlyph !== 0 && ((rawGlyph + idDelta) & 0xffff) !== 0) {
            mappedGlyphCount += 1;
          }
        }
      }
    }
  } else if (f0Info) {
    for (let cp = 0; cp < 256; cp++) {
      if (cmapBuf[f0Info.glyphArrayOff + cp] !== 0) mappedGlyphCount += 1;
    }
  }

  const hasCodePoint = (cp) => {
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return false;
    if (f12Info && lookupFormat12(cp)) return true;
    if (f4Info && lookupFormat4(cp)) return true;
    if (f0Info && lookupFormat0(cp)) return true;
    return false;
  };

  return {
    mappedGlyphCount,
    selectedFormats: [
      f12Info ? 12 : null,
      f4Info ? 4 : null,
      f0Info ? 0 : null,
    ].filter((x) => x !== null),
    hasCodePoint,
    error: null,
  };
}

/**
 * 局部切片校验字体二进制完整性并构造 O(log N) cmap 查询器。
 */
export function inspectFontBinary(filePath) {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      format: 'unknown',
      parseable: false,
      size: 0,
      mappedGlyphCount: 0,
      selectedFormats: [],
      hasCodePoint: null,
      error: `字体文件不存在: ${filePath}`,
    };
  }

  const stat = fs.statSync(filePath);
  const size = stat.size;
  if (size < MIN_FONT_BYTES) {
    return {
      ok: false,
      format: 'unknown',
      parseable: false,
      size,
      mappedGlyphCount: 0,
      selectedFormats: [],
      hasCodePoint: null,
      error: `字体文件异常过小 (${size} bytes < ${MIN_FONT_BYTES} bytes)，疑似错误响应页或损坏文件`,
    };
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const head = readExact(fd, Math.min(64, size), 0);
    const headAscii = head.toString('utf-8').trimStart().toLowerCase();
    if (
      headAscii.startsWith('<!doctype') ||
      headAscii.startsWith('<html') ||
      headAscii.startsWith('<?xml')
    ) {
      return {
        ok: false,
        format: 'unknown',
        parseable: false,
        size,
        mappedGlyphCount: 0,
        selectedFormats: [],
        hasCodePoint: null,
        error: '文件内容为 HTML/XML 网页而非二进制字体，请检查字体直链',
      };
    }

    const magicU32 = head.readUInt32BE(0);
    const magicTag = readTag(head, 0);

    let format = 'unknown';
    let parsed;

    if (magicU32 === 0x00010000 || magicTag === 'true') {
      format = 'ttf';
      parsed = parseSfntCmapAndMaxp(fd, size, 0);
    } else if (magicTag === 'OTTO') {
      format = 'otf';
      parsed = parseSfntCmapAndMaxp(fd, size, 0);
    } else if (magicTag === 'ttcf') {
      format = 'ttc';
      if (head.length < 16) {
        return {
          ok: false,
          format,
          parseable: false,
          size,
          mappedGlyphCount: 0,
          selectedFormats: [],
          hasCodePoint: null,
          error: 'TTC 字体集文件头不完整',
        };
      }
      const numFonts = head.readUInt32BE(8);
      if (numFonts < 1 || numFonts > 1024) {
        return {
          ok: false,
          format,
          parseable: false,
          size,
          mappedGlyphCount: 0,
          selectedFormats: [],
          hasCodePoint: null,
          error: `TTC 包含非法子字体数量 (${numFonts})`,
        };
      }
      const firstFontOffset = head.readUInt32BE(12);
      parsed = parseSfntCmapAndMaxp(fd, size, firstFontOffset);
    } else if (magicTag === 'wOFF') {
      format = 'woff';
      parsed = parseWoff1CmapAndMaxp(fd, size);
    } else if (magicTag === 'wOF2') {
      if (size < 48) {
        return {
          ok: false,
          format: 'woff2',
          parseable: false,
          size,
          mappedGlyphCount: 0,
          selectedFormats: [],
          hasCodePoint: null,
          error: 'WOFF 2.0 文件头截断',
        };
      }
      return {
        ok: true,
        format: 'woff2',
        parseable: false,
        size,
        mappedGlyphCount: null,
        selectedFormats: [],
        hasCodePoint: null,
        error: null,
      };
    } else {
      return {
        ok: false,
        format: 'unknown',
        parseable: false,
        size,
        mappedGlyphCount: 0,
        selectedFormats: [],
        hasCodePoint: null,
        error: `非法字体魔数 0x${magicU32.toString(16).padStart(8, '0')}，仅支持 TTF/OTF/TTC/WOFF/WOFF2`,
      };
    }

    if (parsed.error || !parsed.cmapBuf) {
      return {
        ok: false,
        format,
        parseable: false,
        size,
        mappedGlyphCount: 0,
        selectedFormats: [],
        hasCodePoint: null,
        error: parsed.error ?? '解析字体 cmap 表失败',
      };
    }

    if (parsed.maxpNumGlyphs !== null && parsed.maxpNumGlyphs <= 0) {
      return {
        ok: false,
        format,
        parseable: true,
        size,
        mappedGlyphCount: 0,
        selectedFormats: [],
        hasCodePoint: null,
        error: '字体 maxp 表声明 0 个字形，文件已损坏',
      };
    }

    const lookup = buildCmapLookup(parsed.cmapBuf);
    if (lookup.error || !lookup.hasCodePoint) {
      return {
        ok: false,
        format,
        parseable: false,
        size,
        mappedGlyphCount: 0,
        selectedFormats: [],
        hasCodePoint: null,
        error: lookup.error ?? '构造 cmap 查询表失败',
      };
    }

    if (lookup.mappedGlyphCount <= 0) {
      return {
        ok: false,
        format,
        parseable: true,
        size,
        mappedGlyphCount: 0,
        selectedFormats: lookup.selectedFormats,
        hasCodePoint: lookup.hasCodePoint,
        error: '字体 cmap 有效映射字形数为 0，无法渲染任何文字',
      };
    }

    return {
      ok: true,
      format,
      parseable: true,
      size,
      mappedGlyphCount: lookup.mappedGlyphCount,
      selectedFormats: lookup.selectedFormats,
      hasCodePoint: lookup.hasCodePoint,
      error: null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function shouldSkipCodePoint(ch, cp) {
  if (/\s/u.test(ch)) return true;
  if (/\p{Cc}|\p{Cf}/u.test(ch)) return true;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true;
  return false;
}

/**
 * 校验一组可解析字体（并集）对歌词文本的真实字形覆盖度：
 * - 先执行 Unicode NFC 规范化（避免日语浊音/西文变音分解误报）；
 * - 自动过滤空白、控制/格式字符 (\p{Cc}/\p{Cf}) 与变体选择符 IVS；
 * - 返回缺失字符与涉及行 ID 列表。
 */
export function checkTextCoverage(fonts, lines) {
  const parseableFonts = fonts.filter(
    (f) => f && f.ok && f.parseable && typeof f.hasCodePoint === 'function'
  );
  const checkedSet = new Set();
  const missingMap = new Map();

  for (const item of lines) {
    const text = typeof item === 'string' ? item : item?.text ?? '';
    const lineId = typeof item === 'string' ? null : item?.id ?? null;
    if (!text) continue;

    const normalized = text.normalize('NFC');
    for (const ch of normalized) {
      const cp = ch.codePointAt(0);
      if (cp === undefined || shouldSkipCodePoint(ch, cp)) continue;
      checkedSet.add(cp);

      const covered = parseableFonts.some((f) => f.hasCodePoint(cp));
      if (!covered) {
        let entry = missingMap.get(cp);
        if (!entry) {
          entry = {
            char: ch,
            codePoint: cp,
            hex: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
            lineIds: new Set(),
          };
          missingMap.set(cp, entry);
        }
        if (lineId) entry.lineIds.add(lineId);
      }
    }
  }

  return {
    checkedUniqueChars: checkedSet.size,
    missing: Array.from(missingMap.values()).map((entry) => ({
      char: entry.char,
      codePoint: entry.codePoint,
      hex: entry.hex,
      lineIds: Array.from(entry.lineIds),
    })),
  };
}
