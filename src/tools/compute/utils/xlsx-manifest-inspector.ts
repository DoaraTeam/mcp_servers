import * as fs from "node:fs";
import * as zlib from "node:zlib";

export interface XlsxInspectDetails {
  sheetNames?: string[];
  columns?: string[];
  rowCount?: number;
  preview?: unknown[];
  imageCount?: number;
  parseWarning?: string;
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CD_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const MAX_XLSX_INSPECT_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_COLUMNS = 50;
const MAX_SAMPLE_ROWS = 5;
const MAX_CELL_CHARS = 120;

function findZipEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) return offset;
  }
  return -1;
}

function extractZipEntries(
  buf: Buffer,
  wantedNames: ReadonlySet<string>,
): { entries: Map<string, string>; imageCount: number } {
  const entries = new Map<string, string>();
  const eocdOffset = findZipEocdOffset(buf);
  if (eocdOffset < 0) return { entries, imageCount: 0 };

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let cursor = buf.readUInt32LE(eocdOffset + 16);
  let imageCount = 0;

  for (let i = 0; i < cdCount && cursor + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(cursor) !== ZIP_CD_SIGNATURE) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const entryName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryName.startsWith("xl/media/")) imageCount += 1;
    if (!wantedNames.has(entryName)) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_SIGNATURE) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const slice = buf.subarray(dataStart, dataEnd);
    let raw: Buffer | null = null;
    if (method === 0) {
      raw = slice;
    } else if (method === 8) {
      raw = zlib.inflateRawSync(slice);
    }
    if (raw) entries.set(entryName, raw.toString("utf8"));
  }

  return { entries, imageCount };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function truncateCell(raw: string): string {
  return raw.length > MAX_CELL_CHARS ? `${raw.slice(0, MAX_CELL_CHARS)}...` : raw;
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const items: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null = siRe.exec(xml);
  while (siMatch) {
    const tParts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null = tRe.exec(siMatch[1]!);
    while (tMatch) {
      tParts.push(decodeXmlEntities(tMatch[1]!));
      tMatch = tRe.exec(siMatch[1]!);
    }
    items.push(truncateCell(tParts.join("")));
    siMatch = siRe.exec(xml);
  }
  return items;
}

function parseSheetNames(workbookXml: string | undefined): string[] {
  if (!workbookXml) return [];
  const names: string[] = [];
  const sheetRe = /<sheet\b[^>]*\bname="([^"]+)"/g;
  let match: RegExpExecArray | null = sheetRe.exec(workbookXml);
  while (match) {
    names.push(decodeXmlEntities(match[1]!));
    match = sheetRe.exec(workbookXml);
  }
  return names;
}

function decodeCellValue(cellAttrs: string, cellBody: string, sharedStrings: readonly string[]): string {
  const typeMatch = /\bt="([^"]+)"/.exec(cellAttrs);
  const cellType = typeMatch?.[1] ?? "";
  if (cellType === "inlineStr") {
    const inlineMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(cellBody);
    const rawInline = inlineMatch ? decodeXmlEntities(inlineMatch[1]!) : "";
    return truncateCell(rawInline);
  }
  const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellBody);
  const rawV = vMatch ? decodeXmlEntities(vMatch[1]!) : "";
  if (cellType === "s") {
    const idx = Number(rawV);
    const shared = Number.isInteger(idx) ? sharedStrings[idx] : undefined;
    return truncateCell(shared ?? "");
  }
  return truncateCell(rawV);
}

function parseFirstWorksheetRows(
  sheetXml: string | undefined,
  sharedStrings: readonly string[],
  maxRowsToDecode: number,
): { rowCount: number; decodedRows: string[][] } {
  if (!sheetXml) return { rowCount: 0, decodedRows: [] };

  let rowCount = 0;
  const decodedRows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null = rowRe.exec(sheetXml);

  while (rowMatch) {
    rowCount += 1;
    if (decodedRows.length < maxRowsToDecode) {
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cellMatch: RegExpExecArray | null = cellRe.exec(rowMatch[1]!);
      while (cellMatch && cells.length < MAX_COLUMNS) {
        cells.push(decodeCellValue(cellMatch[1] ?? "", cellMatch[2] ?? "", sharedStrings));
        cellMatch = cellRe.exec(rowMatch[1]!);
      }
      if (cells.some((c) => c.length > 0)) decodedRows.push(cells);
    }
    rowMatch = rowRe.exec(sheetXml);
  }

  return { rowCount: Math.max(0, rowCount - 1), decodedRows };
}

/**
 * Đọc trực tiếp metadata nhẹ (.xlsx OOXML từ Buffer, dùng chung cho Drive & Turn Manifest).
 */
export function inspectXlsxBuffer(
  buffer: Buffer,
  sizeBytes: number = buffer.length,
): XlsxInspectDetails {
  if (sizeBytes > MAX_XLSX_INSPECT_BYTES) {
    return { parseWarning: `File .xlsx quá lớn (${sizeBytes} bytes) để preview nhanh.` };
  }
  try {
    const { entries, imageCount } = extractZipEntries(
      buffer,
      new Set(["xl/workbook.xml", "xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"]),
    );
    const sheetNames = parseSheetNames(entries.get("xl/workbook.xml"));
    const sheetXml = entries.get("xl/worksheets/sheet1.xml");
    if (sheetNames.length === 0 && !sheetXml) {
      return { parseWarning: "Không đọc được metadata XML của file .xlsx" };
    }

    const sharedStrings = parseSharedStrings(entries.get("xl/sharedStrings.xml"));
    const { rowCount, decodedRows } = parseFirstWorksheetRows(
      sheetXml,
      sharedStrings,
      1 + MAX_SAMPLE_ROWS,
    );
    const columns = (decodedRows[0] ?? []).filter(Boolean);
    const preview = decodedRows.slice(1, 1 + MAX_SAMPLE_ROWS);
    if (imageCount > 0) {
      return { sheetNames, columns, rowCount, preview, imageCount };
    }
    return { sheetNames, columns, rowCount, preview };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { parseWarning: `Không giải nén được preview .xlsx: ${message}` };
  }
}

/**
 * Đọc metadata nhẹ (.xlsx OOXML bằng node:zlib, không cài SheetJS) cho turn-artifact-manifest.
 */
export async function inspectXlsxArtifact(
  fullPath: string,
  sizeBytes: number,
): Promise<XlsxInspectDetails> {
  if (sizeBytes > MAX_XLSX_INSPECT_BYTES) {
    return { parseWarning: `File .xlsx quá lớn (${sizeBytes} bytes) để preview nhanh.` };
  }
  const buffer = await fs.promises.readFile(fullPath).catch(() => null);
  if (!buffer) return {};
  return inspectXlsxBuffer(buffer, sizeBytes);
}
