import { AuthenticationError, NotFoundError, ValidationError } from "@/core/errors.js";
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

export interface EnsureGridCapacityResult {
  sheetId: number;
  title: string;
  expandedRows: number;
  expandedCols: number;
  createdSheet: boolean;
}

export interface SheetTabSummary {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
  frozenRowCount: number;
}

interface BatchUpdateSpreadsheetResponse {
  replies?: Array<{
    addSheet?: { properties?: SheetMetadataEntry["properties"] };
    addChart?: { chart?: { chartId?: number; spec?: { title?: string } } };
  }>;
}

export async function fetchSpreadsheetTabsMeta(
  spreadsheetId: string,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<SpreadsheetOverviewResponse> {
  return sheetsFetch<SpreadsheetOverviewResponse>(
    `/${spreadsheetId}?fields=properties.title,sheets.properties(sheetId,title,index,gridProperties)`,
    config,
  );
}

export async function addSheetTab(params: {
  spreadsheetId: string;
  title: string;
  rowCount?: number;
  columnCount?: number;
  frozenRowCount?: number;
  ignoreIfExists?: boolean;
  config: GoogleSheetsConnectionConfig | undefined;
}): Promise<SheetTabSummary & { alreadyExists: boolean }> {
  const cleanTitle = params.title.trim();
  if (!cleanTitle) throw new ValidationError("Tên tab mới không được để trống.");
  const meta = await fetchSpreadsheetTabsMeta(params.spreadsheetId, params.config);
  const existing = meta.sheets.find(
    (s) => s.properties.title.toLowerCase() === cleanTitle.toLowerCase(),
  );
  if (existing) {
    if (!params.ignoreIfExists) {
      throw new ValidationError(
        `Tab "${existing.properties.title}" đã tồn tại trong spreadsheet ${params.spreadsheetId}.`,
      );
    }
    return {
      sheetId: existing.properties.sheetId,
      title: existing.properties.title,
      rowCount: existing.properties.gridProperties?.rowCount ?? 1000,
      columnCount: existing.properties.gridProperties?.columnCount ?? 26,
      frozenRowCount: existing.properties.gridProperties?.frozenRowCount ?? 0,
      alreadyExists: true,
    };
  }

  const defaultRows = Math.max(100, params.rowCount ?? 1000);
  const defaultCols = Math.max(10, params.columnCount ?? 26);
  const gridProperties: Record<string, number> = {
    rowCount: defaultRows,
    columnCount: defaultCols,
  };
  if (params.frozenRowCount && params.frozenRowCount > 0) {
    gridProperties.frozenRowCount = params.frozenRowCount;
  }
  const res = await sheetsFetch<BatchUpdateSpreadsheetResponse>(
    `/${params.spreadsheetId}:batchUpdate`,
    params.config,
    {
      method: "POST",
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title: cleanTitle, gridProperties } } }],
      }),
    },
  );
  const createdProps = res.replies?.[0]?.addSheet?.properties;
  if (!createdProps) {
    throw new Error(`Google Sheets API không trả về thông tin tab "${cleanTitle}" vừa tạo.`);
  }
  return {
    sheetId: createdProps.sheetId,
    title: createdProps.title,
    rowCount: createdProps.gridProperties?.rowCount ?? defaultRows,
    columnCount: createdProps.gridProperties?.columnCount ?? defaultCols,
    frozenRowCount: createdProps.gridProperties?.frozenRowCount ?? 0,
    alreadyExists: false,
  };
}

export async function deleteSheetTab(params: {
  spreadsheetId: string;
  sheetName?: string;
  sheetId?: number;
  config: GoogleSheetsConnectionConfig | undefined;
}): Promise<{ deletedSheetId: number; deletedTitle: string }> {
  const meta = await fetchSpreadsheetTabsMeta(params.spreadsheetId, params.config);
  let target: SheetMetadataEntry | undefined;
  if (params.sheetId !== undefined) {
    target = meta.sheets.find((s) => s.properties.sheetId === params.sheetId);
  } else if (params.sheetName?.trim()) {
    const cleanName = params.sheetName.trim().toLowerCase();
    target = meta.sheets.find((s) => s.properties.title.toLowerCase() === cleanName);
  }
  if (!target) {
    throw new NotFoundError(
      `Tab "${params.sheetName ?? params.sheetId ?? ""}" trong spreadsheet ${params.spreadsheetId}`,
    );
  }
  if (meta.sheets.length <= 1) {
    throw new ValidationError("Không thể xóa tab duy nhất còn lại trong spreadsheet.");
  }
  await sheetsFetch(`/${params.spreadsheetId}:batchUpdate`, params.config, {
    method: "POST",
    body: JSON.stringify({ requests: [{ deleteSheet: { sheetId: target.properties.sheetId } }] }),
  });
  return {
    deletedSheetId: target.properties.sheetId,
    deletedTitle: target.properties.title,
  };
}

export async function clearSheetValues(
  spreadsheetId: string,
  range: string,
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<{ clearedRange: string }> {
  const res = await sheetsFetch<{ clearedRange?: string }>(
    `/${spreadsheetId}/values/${encodeURIComponent(range)}:clear`,
    config,
    { method: "POST", body: JSON.stringify({}) },
  );
  return { clearedRange: res.clearedRange ?? range };
}

export async function ensureSheetTabAndGridCapacity(params: {
  spreadsheetId: string;
  sheetName?: string;
  sheetId?: number;
  neededRows: number;
  neededCols: number;
  createIfMissing?: boolean;
  config: GoogleSheetsConnectionConfig | undefined;
}): Promise<EnsureGridCapacityResult> {
  const meta = await fetchSpreadsheetTabsMeta(params.spreadsheetId, params.config);
  let target: SheetMetadataEntry | undefined;
  if (params.sheetId !== undefined) {
    target = meta.sheets.find((s) => s.properties.sheetId === params.sheetId);
  } else if (params.sheetName?.trim()) {
    const expected = params.sheetName.trim().toLowerCase();
    target = meta.sheets.find((s) => s.properties.title.toLowerCase() === expected);
  } else {
    target = meta.sheets[0];
  }

  if (!target) {
    if (params.createIfMissing && params.sheetName?.trim()) {
      const created = await addSheetTab({
        spreadsheetId: params.spreadsheetId,
        title: params.sheetName.trim(),
        rowCount: Math.max(1000, params.neededRows),
        columnCount: Math.max(26, params.neededCols),
        ignoreIfExists: true,
        config: params.config,
      });
      return {
        sheetId: created.sheetId,
        title: created.title,
        expandedRows: 0,
        expandedCols: 0,
        createdSheet: !created.alreadyExists,
      };
    }
    const available = meta.sheets.map((s) => `"${s.properties.title}"`).join(", ");
    throw new NotFoundError(
      `Tab "${params.sheetName ?? params.sheetId}" (hiện có: ${available || "không có"}). Dùng create_sheet_tab hoặc truyền createSheetIfMissing=true.`,
    );
  }

  const curRows = target.properties.gridProperties?.rowCount ?? 1000;
  const curCols = target.properties.gridProperties?.columnCount ?? 26;
  const addRows = Math.max(0, params.neededRows - curRows);
  const addCols = Math.max(0, params.neededCols - curCols);
  const requests: Record<string, unknown>[] = [];
  if (addRows > 0) {
    requests.push({
      appendDimension: { sheetId: target.properties.sheetId, dimension: "ROWS", length: addRows },
    });
  }
  if (addCols > 0) {
    requests.push({
      appendDimension: { sheetId: target.properties.sheetId, dimension: "COLUMNS", length: addCols },
    });
  }
  if (requests.length > 0) {
    await applyPostWriteRequests(params.spreadsheetId, requests, params.config);
  }
  return {
    sheetId: target.properties.sheetId,
    title: target.properties.title,
    expandedRows: addRows,
    expandedCols: addCols,
    createdSheet: false,
  };
}

export async function addEmbeddedChartsBatch(
  spreadsheetId: string,
  addChartRequests: Record<string, unknown>[],
  config: GoogleSheetsConnectionConfig | undefined,
): Promise<{ chartId: number; title?: string }[]> {
  if (addChartRequests.length === 0) return [];
  const res = await sheetsFetch<BatchUpdateSpreadsheetResponse>(
    `/${spreadsheetId}:batchUpdate`,
    config,
    {
      method: "POST",
      body: JSON.stringify({ requests: addChartRequests.map((chart) => ({ addChart: { chart } })) }),
    },
  );
  return (res.replies ?? [])
    .map((reply) => reply.addChart?.chart)
    .filter((c): c is { chartId: number; spec?: { title?: string } } => typeof c?.chartId === "number")
    .map((c) => ({ chartId: c.chartId, ...(c.spec?.title ? { title: c.spec.title } : {}) }));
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
