import { AuthenticationError, NotFoundError } from "@/core/errors.js";
import {
  quoteA1SheetName,
  type BatchRangeSlice,
  type CellMatrixValue,
  type SheetMetadataEntry,
  type SpreadsheetOverviewResponse,
} from "@/tools/google_sheets/utils/sheet-layout-analyzer.js";

/** Config mcp-auth trả về cho provider "google_sheets" */
export interface GoogleSheetsConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const OVERVIEW_SCAN_ROWS = 120;
const OVERVIEW_SCAN_END_COL = "AZ";
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1_500;
const RETRYABLE_HTTP_STATUS = new Set([429, 503]);

function resolveToken(config?: GoogleSheetsConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Google Sheets. Vào Settings để kết nối trước.");
  }
  return token;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sheetsFetch<T = unknown>(
  path: string,
  config: GoogleSheetsConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    const res = await fetch(`${SHEETS_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });

    if (!res.ok) {
      const body = await res.text();
      lastError = new Error(
        `Google Sheets API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`,
      );
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < MAX_RETRY_ATTEMPTS) {
        const jitter = Math.floor(Math.random() * 300);
        await sleep(RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1) + jitter);
        continue;
      }
      throw lastError;
    }

    return (await res.json()) as T;
  }

  throw lastError ?? new Error("Google Sheets API thất bại không rõ nguyên nhân.");
}

interface ValuesResponsePayload {
  values?: CellMatrixValue[][];
}

export interface BatchUpdateValuesApiResult {
  spreadsheetId?: string;
  totalUpdatedRows?: number;
  totalUpdatedColumns?: number;
  totalUpdatedCells?: number;
}

export async function fetchSheetOverviewGrid(
  spreadsheetId: string,
  sheetName: string | undefined,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<{
  overview: SpreadsheetOverviewResponse;
  targetSheet: SheetMetadataEntry;
  tailValues?: CellMatrixValue[][];
  tailStartRow?: number;
}> {
  const meta = await sheetsFetch<SpreadsheetOverviewResponse>(
    `/${spreadsheetId}?fields=properties.title,sheets(properties,merges)`,
    config,
  );

  const targetMeta = sheetName
    ? meta.sheets.find((s) => s.properties.title.toLowerCase() === sheetName.trim().toLowerCase())
    : meta.sheets[0];

  if (!targetMeta) {
    throw new NotFoundError(`Tab "${sheetName}" trong spreadsheet ${spreadsheetId}`);
  }

  const rowCount = targetMeta.properties.gridProperties?.rowCount ?? OVERVIEW_SCAN_ROWS;
  const maxOverviewRow = Math.min(rowCount, OVERVIEW_SCAN_ROWS);
  const quotedTab = quoteA1SheetName(targetMeta.properties.title);
  const overviewRange = `${quotedTab}!A1:${OVERVIEW_SCAN_END_COL}${maxOverviewRow}`;
  const gridFields =
    "properties.title,sheets(properties,merges,data(startRow,startColumn,rowData.values(formattedValue,userEnteredValue,effectiveValue,userEnteredFormat.numberFormat,dataValidation.condition)))";

  const gridOverview = await sheetsFetch<SpreadsheetOverviewResponse>(
    `/${spreadsheetId}?ranges=${encodeURIComponent(overviewRange)}&includeGridData=true&fields=${encodeURIComponent(gridFields)}`,
    config,
  );

  const populatedSheet =
    gridOverview.sheets.find((s) => s.properties.sheetId === targetMeta.properties.sheetId) ?? targetMeta;

  let tailValues: CellMatrixValue[][] | undefined;
  let tailStartRow: number | undefined;
  if (rowCount > OVERVIEW_SCAN_ROWS) {
    tailStartRow = OVERVIEW_SCAN_ROWS + 1;
    const tailRange = `${quotedTab}!A${tailStartRow}:${OVERVIEW_SCAN_END_COL}${rowCount}`;
    const tailRes = await sheetsFetch<ValuesResponsePayload>(
      `/${spreadsheetId}/values/${encodeURIComponent(tailRange)}?valueRenderOption=FORMULA`,
      config,
    );
    tailValues = tailRes.values;
  }

  return {
    overview: meta,
    targetSheet: { ...targetMeta, data: populatedSheet.data },
    tailValues,
    tailStartRow,
  };
}

export async function insertRowsBeforeIndex(
  spreadsheetId: string,
  sheetId: number,
  beforeRowOneBased: number,
  rowCount: number,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<void> {
  if (rowCount <= 0) return;
  const startIndex = Math.max(0, beforeRowOneBased - 1);
  await sheetsFetch(`/${spreadsheetId}:batchUpdate`, config, {
    method: "POST",
    body: JSON.stringify({
      requests: [
        {
          insertDimension: {
            range: {
              sheetId,
              dimension: "ROWS",
              startIndex,
              endIndex: startIndex + rowCount,
            },
            inheritFromBefore: true,
          },
        },
      ],
    }),
  });
}

export async function batchUpdateRanges(
  spreadsheetId: string,
  data: BatchRangeSlice[],
  valueInputOption: "USER_ENTERED" | "RAW",
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<BatchUpdateValuesApiResult> {
  return sheetsFetch<BatchUpdateValuesApiResult>(`/${spreadsheetId}/values:batchUpdate`, config, {
    method: "POST",
    body: JSON.stringify({
      valueInputOption,
      data,
    }),
  });
}

export async function readRowsFormulas(
  spreadsheetId: string,
  sheetName: string,
  startRowOneBased: number,
  endRowOneBased: number,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<CellMatrixValue[][]> {
  const safeStart = Math.max(1, startRowOneBased);
  const safeEnd = Math.max(safeStart, endRowOneBased);
  const quotedTab = quoteA1SheetName(sheetName);
  const range = `${quotedTab}!A${safeStart}:${OVERVIEW_SCAN_END_COL}${safeEnd}`;
  const res = await sheetsFetch<ValuesResponsePayload>(
    `/${spreadsheetId}/values/${encodeURIComponent(range)}?valueRenderOption=FORMULA`,
    config,
  );
  return res.values ?? [];
}

export async function readRowFormulas(
  spreadsheetId: string,
  sheetName: string,
  rowOneBased: number,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<CellMatrixValue[]> {
  const rows = await readRowsFormulas(spreadsheetId, sheetName, rowOneBased, rowOneBased, config);
  return rows[0] ?? [];
}

export async function applyPostWriteRequests(
  spreadsheetId: string,
  requests: Record<string, unknown>[],
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<void> {
  if (requests.length === 0) return;
  await sheetsFetch(`/${spreadsheetId}:batchUpdate`, config, {
    method: "POST",
    body: JSON.stringify({ requests }),
  });
}
