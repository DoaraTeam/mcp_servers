import * as fs from "node:fs";
import type { Download, Page } from "playwright";
import { NotFoundError, ValidationError } from "@/core/errors.js";
import {
  resolveSafeTurnFilePath,
  sanitizeArtifactFilename,
  sanitizeTurnId,
} from "@/core/turn-artifacts.js";
import { PLAYWRIGHT_CONSTANTS } from "./browser-constants.js";

export interface ExtractedTableData {
  headers: string[];
  rows: string[][];
}

export interface ArtifactEnvelope {
  containerPath: string;
  filename: string;
  bytes: number;
  rowCount: number;
  columns: string[];
  headRows: string[][];
}

/**
 * Escapes a CSV cell per RFC 4180 while keeping newlines safely quoted.
 */
export function escapeCsvCell(value: string): string {
  const needsQuotes =
    value.includes(",") ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r");
  if (!needsQuotes) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Serializes table headers and rows into a UTF-8 CSV string.
 */
export function serializeTableToCsv(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const lines: string[] = [];
  if (headers.length > 0) {
    lines.push(headers.map((cell) => escapeCsvCell(cell)).join(","));
  }
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(","));
  }
  return lines.join("\n");
}

/**
 * Extracts a structured HTML table from the active Playwright Page.
 */
export async function extractTableFromPage(
  page: Page,
  options: { tableIndex?: number; selector?: string },
): Promise<ExtractedTableData> {
  const result = await page.evaluate(
    (opts: { tableIndex?: number; selector?: string }): ExtractedTableData | null => {
      let table: HTMLTableElement | null = null;
      if (opts.selector) {
        const found = document.querySelector(opts.selector);
        table = found instanceof HTMLTableElement ? found : null;
      } else {
        const allTables = Array.from(document.querySelectorAll("table"));
        const idx = opts.tableIndex ?? 0;
        table = allTables[idx] ?? null;
      }

      if (!table) return null;

      const theadRows = Array.from(table.querySelectorAll("thead tr"));
      const tbodyRows = Array.from(table.querySelectorAll("tbody tr"));
      const allRows = Array.from(table.querySelectorAll("tr"));

      let orderedTrs: Element[] = [];
      if (theadRows.length > 0) {
        const headerTr = theadRows[theadRows.length - 1];
        const dataTrs = tbodyRows.length > 0 ? tbodyRows : allRows.slice(theadRows.length);
        orderedTrs = [headerTr, ...dataTrs];
      } else {
        orderedTrs = allRows;
      }

      if (orderedTrs.length === 0) {
        return { headers: [], rows: [] };
      }

      const matrix = orderedTrs.map((tr) =>
        Array.from(tr.querySelectorAll("th, td")).map((cell) =>
          (cell.textContent || "").replace(/\s+/g, " ").trim(),
        ),
      );
      const headers = matrix[0] ?? [];
      const rows = matrix
        .slice(1)
        .filter((cells) => cells.some((c) => c.length > 0));

      return { headers, rows };
    },
    options,
  );

  if (!result) {
    throw new NotFoundError("HTML table matching requested index/selector");
  }
  if (result.headers.length === 0 && result.rows.length === 0) {
    throw new ValidationError("Bảng HTML tìm thấy nhưng không có dữ liệu.");
  }
  return result;
}

/**
 * Writes an extracted table CSV inside `/tmp/artifacts/<turnId>/` and returns a compact summary.
 */
export function writeTableCsvToTurnArtifact(params: {
  turnId: string;
  filename?: string;
  table: ExtractedTableData;
}): ArtifactEnvelope {
  const safeTurnId = sanitizeTurnId(params.turnId);
  const safeFile = sanitizeArtifactFilename(
    params.filename || PLAYWRIGHT_CONSTANTS.DEFAULT_TABLE_FILENAME,
  );
  const csv = serializeTableToCsv(params.table.headers, params.table.rows);
  const bytes = Buffer.byteLength(csv, "utf8");

  if (bytes > PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES) {
    throw new ValidationError(
      `Bảng CSV vượt quá giới hạn ${PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES} bytes (${bytes} bytes).`,
    );
  }

  const hostPath = resolveSafeTurnFilePath(safeTurnId, safeFile);
  fs.writeFileSync(hostPath, csv, "utf8");

  return {
    containerPath: `/tmp/artifacts/${safeTurnId}/${safeFile}`,
    filename: safeFile,
    bytes,
    rowCount: params.table.rows.length,
    columns: params.table.headers,
    headRows: params.table.rows.slice(0, PLAYWRIGHT_CONSTANTS.MAX_TABLE_PREVIEW_ROWS),
  };
}

/**
 * Persists a Playwright Download into `/tmp/artifacts/<turnId>/` enforcing the 20 MB limit.
 */
export async function savePlaywrightDownloadToArtifact(params: {
  turnId: string;
  filename?: string;
  download: Download;
}): Promise<{ containerPath: string; filename: string; bytes: number }> {
  const safeTurnId = sanitizeTurnId(params.turnId);
  const rawName = params.filename || params.download.suggestedFilename() || "download.bin";
  const safeFile = sanitizeArtifactFilename(rawName);
  const tempPath = await params.download.path();

  if (!tempPath) {
    throw new ValidationError("Playwright không tạo được file tải về hợp lệ.");
  }

  const stat = fs.statSync(tempPath);
  if (stat.size > PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES) {
    fs.rmSync(tempPath, { force: true });
    throw new ValidationError(
      `File tải về vượt quá giới hạn ${PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES} bytes (${stat.size} bytes).`,
    );
  }

  const hostPath = resolveSafeTurnFilePath(safeTurnId, safeFile);
  fs.copyFileSync(tempPath, hostPath);

  return {
    containerPath: `/tmp/artifacts/${safeTurnId}/${safeFile}`,
    filename: safeFile,
    bytes: stat.size,
  };
}
