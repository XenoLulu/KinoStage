export type FontBinaryFormat = 'ttf' | 'otf' | 'ttc' | 'woff' | 'woff2' | 'unknown';

export interface FontBinaryInspection {
  ok: boolean;
  format: FontBinaryFormat;
  parseable: boolean;
  size: number;
  mappedGlyphCount: number | null;
  selectedFormats: number[];
  hasCodePoint: ((codePoint: number) => boolean) | null;
  error: string | null;
}

export interface TextCoverageLineInput {
  id?: string;
  text: string;
}

export interface MissingGlyphEntry {
  char: string;
  codePoint: number;
  hex: string;
  lineIds: string[];
}

export interface TextCoverageReport {
  checkedUniqueChars: number;
  missing: MissingGlyphEntry[];
}

export function inspectFontBinary(filePath: string): FontBinaryInspection;

export function checkTextCoverage(
  fonts: ReadonlyArray<FontBinaryInspection>,
  lines: ReadonlyArray<string | TextCoverageLineInput>
): TextCoverageReport;
