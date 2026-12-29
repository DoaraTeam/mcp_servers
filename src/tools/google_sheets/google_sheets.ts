import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  addEmbeddedChartsBatch,
  addSheetTab,
  applyPostWriteRequests,
  batchUpdateRanges,
  clearSheetValues,
  deleteSheetTab,
  ensureSheetTabAndGridCapacity,
  fetchSheetOverviewGrid,
  insertRowsBeforeIndex,
  readRowsFormulas,
  sheetsFetch,
  type GoogleSheetsConnectionConfig,
} from "@/tools/google_sheets/utils/google-sheets-client.js";
import {
  analyzeSheetLayout,
  calculateBatchChunkSize,
  computeExpandedFooterUpdates,
  computeNeededGridDimensions,
  detectIsoDateColumnIndices,
  findFormulaGapSpansFromRow,
  normalizeMatrixForUserEntered,
  parseA1CellAnchor,
  parseA1RangeToGrid,
  quoteA1SheetName,
  splitMatrixByWritableSpans,
  type BatchRangeSlice,
  type CellMatrixValue,
} from "@/tools/google_sheets/utils/sheet-layout-analyzer.js";
import { readTurnJsonFile } from "@/core/turn-artifacts.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_sheets";

interface SpreadsheetInfo {
  properties: { title: string };
  sheets: {
    properties: {
      sheetId: number;
      title: string;
      gridProperties?: { rowCount?: number; columnCount?: number };
    };
  }[];
}

interface ValuesResponse {
  range: string;
  values?: unknown[][];
}

interface CreatedSpreadsheet {
  spreadsheetId?: string;
  spreadsheetUrl?: string;
}

type CellValue = string | number | boolean;

interface BatchUpdateArgs {
  spreadsheetId: string;
  sheetName?: string;
  startRow?: number;
  range?: string;
  values?: CellMatrixValue[][];
  payloadFilePath?: string;
  turnId?: string;
  writableColumns?: string[];
  insertBeforeRow?: number;
  sheetId?: number;
  valueInputOption?: "USER_ENTERED" | "RAW";
  createSheetIfMissing?: boolean;
  formatHeaderRow?: boolean;
  freezeHeaderRow?: boolean;
  charts?: ChartSpecInput[];
}

type NativeChartType = "COLUMN" | "BAR" | "LINE" | "AREA" | "PIE";

interface ChartSpecInput {
  title: string;
  chartType: NativeChartType;
  domainRange: string;
  seriesRanges: string[];
  sourceSheetName?: string;
  targetSheetName?: string;
  anchorCell?: string;
  hasHeaderRow?: boolean;
  widthPixels?: number;
  heightPixels?: number;
}

const chartEntrySchema = z.object({
  title: z.string().describe("Tiêu đề biểu đồ"),
  chartType: z.enum(["COLUMN", "BAR", "LINE", "AREA", "PIE"]),
  domainRange: z.string().describe("Vùng nhãn trục X, vd 'A1:A10' hoặc 'Biểu đồ!A5:A15'"),
  seriesRanges: z.array(z.string()).min(1).max(6).describe("Vùng số liệu trục Y, vd ['B1:B10'] hoặc ['Biểu đồ!B5:B15']"),
  sourceSheetName: z.string().optional(),
  targetSheetName: z.string().optional(),
  anchorCell: z.string().optional().describe("Ô neo góc trên-trái, vd 'E2' hoặc 'Biểu đồ!D2'"),
  hasHeaderRow: z.boolean().optional(),
  widthPixels: z.number().int().min(200).max(1600).optional(),
  heightPixels: z.number().int().min(150).max(1200).optional(),
});

function buildHeaderFormattingRequests(params: {
  sheetId: number;
  headerRowOneBased: number;
  columnCount: number;
  formatHeaderRow?: boolean;
  freezeHeaderRow?: boolean;
}): Record<string, unknown>[] {
  const requests: Record<string, unknown>[] = [];
  const colEnd = Math.max(1, Math.min(params.columnCount, 52));
  if (params.formatHeaderRow) {
    requests.push({
      repeatCell: {
        range: {
          sheetId: params.sheetId,
          startRowIndex: params.headerRowOneBased - 1,
          endRowIndex: params.headerRowOneBased,
          startColumnIndex: 0,
          endColumnIndex: colEnd,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.91, green: 0.94, blue: 0.97 },
            textFormat: { bold: true },
            verticalAlignment: "MIDDLE",
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat,verticalAlignment)",
      },
    });
    requests.push({
      autoResizeDimensions: {
        dimensions: { sheetId: params.sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: colEnd },
      },
    });
  }
  if (params.freezeHeaderRow) {
    requests.push({
      updateSheetProperties: {
        properties: { sheetId: params.sheetId, gridProperties: { frozenRowCount: params.headerRowOneBased } },
        fields: "gridProperties.frozenRowCount",
      },
    });
  }
  return requests;
}

function toGridCoords(g: {
  startRowIndex: number;
  endRowIndex: number;
  startColumnIndex: number;
  endColumnIndex: number;
}) {
  return {
    startRowIndex: g.startRowIndex,
    endRowIndex: g.endRowIndex,
    startColumnIndex: g.startColumnIndex,
    endColumnIndex: g.endColumnIndex,
  };
}

function buildEmbeddedChartObject(params: {
  item: ChartSpecInput;
  sourceSheetId: number;
  sourceSheetName: string;
  targetSheetId: number;
  defaultAnchorRow: number;
}): Record<string, unknown> {
  const { item, sourceSheetId, sourceSheetName, targetSheetId, defaultAnchorRow } = params;
  const domainGrid = parseA1RangeToGrid(item.domainRange, sourceSheetName);
  const seriesGrids = item.seriesRanges.map((r) => parseA1RangeToGrid(r, sourceSheetName));
  if (seriesGrids.length === 0) {
    throw new ValidationError(`Biểu đồ "${item.title}" cần ít nhất 1 seriesRanges.`);
  }
  const anchor = item.anchorCell
    ? parseA1CellAnchor(item.anchorCell)
    : { rowIndex: defaultAnchorRow, columnIndex: 4 };

  const spec: Record<string, unknown> = { title: item.title };
  if (item.chartType === "PIE") {
    spec.pieChart = {
      legendPosition: "RIGHT_LEGEND",
      domain: { sourceRange: { sources: [{ sheetId: sourceSheetId, ...toGridCoords(domainGrid) }] } },
      series: { sourceRange: { sources: [{ sheetId: sourceSheetId, ...toGridCoords(seriesGrids[0]!) }] } },
    };
  } else {
    const valueAxis = item.chartType === "BAR" ? "BOTTOM_AXIS" : "LEFT_AXIS";
    spec.basicChart = {
      chartType: item.chartType,
      legendPosition: seriesGrids.length > 1 ? "BOTTOM_LEGEND" : "NO_LEGEND",
      headerCount: item.hasHeaderRow === false ? 0 : 1,
      domains: [{ domain: { sourceRange: { sources: [{ sheetId: sourceSheetId, ...toGridCoords(domainGrid) }] } } }],
      series: seriesGrids.map((g) => ({
        series: { sourceRange: { sources: [{ sheetId: sourceSheetId, ...toGridCoords(g) }] } },
        targetAxis: valueAxis,
      })),
    };
  }
  return {
    spec,
    position: {
      overlayPosition: {
        anchorCell: { sheetId: targetSheetId, rowIndex: anchor.rowIndex, columnIndex: anchor.columnIndex },
        widthPixels: item.widthPixels ?? 620,
        heightPixels: item.heightPixels ?? 370,
      },
    },
  };
}

async function createEmbeddedChartsFromSpecs(params: {
  spreadsheetId: string;
  items: ChartSpecInput[];
  defaultSourceSheetName?: string;
  defaultTargetSheetName?: string;
  createTargetSheetIfMissing?: boolean;
  config?: GoogleSheetsConnectionConfig;
}): Promise<Awaited<ReturnType<typeof addEmbeddedChartsBatch>>> {
  const {
    spreadsheetId,
    items,
    defaultSourceSheetName,
    defaultTargetSheetName,
    createTargetSheetIfMissing,
    config,
  } = params;
  const chartPayloads: Record<string, unknown>[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    const effectiveSourceSheet = item.sourceSheetName ?? defaultSourceSheetName;
    const domainParsed = parseA1RangeToGrid(item.domainRange, effectiveSourceSheet);
    const srcTab = await ensureSheetTabAndGridCapacity({
      spreadsheetId,
      sheetName: domainParsed.sheetName ?? effectiveSourceSheet,
      neededRows: domainParsed.endRowIndex,
      neededCols: domainParsed.endColumnIndex,
      createIfMissing: false,
      config,
    });
    const targetAnchor = item.anchorCell ? parseA1CellAnchor(item.anchorCell) : undefined;
    const targetTabName =
      targetAnchor?.sheetName ?? item.targetSheetName ?? defaultTargetSheetName ?? srcTab.title;
    const sameTab = targetTabName.toLowerCase() === srcTab.title.toLowerCase();
    let targetTabId = srcTab.sheetId;
    if (!sameTab) {
      const targetTab = await ensureSheetTabAndGridCapacity({
        spreadsheetId,
        sheetName: targetTabName,
        neededRows: Math.max(100, (targetAnchor?.rowIndex ?? idx * 19) + 25),
        neededCols: Math.max(12, (targetAnchor?.columnIndex ?? 4) + 8),
        createIfMissing: createTargetSheetIfMissing,
        config,
      });
      targetTabId = targetTab.sheetId;
    }
    chartPayloads.push(
      buildEmbeddedChartObject({
        item: { ...item, sourceSheetName: effectiveSourceSheet },
        sourceSheetId: srcTab.sheetId,
        sourceSheetName: srcTab.title,
        targetSheetId: targetTabId,
        defaultAnchorRow: idx * 19,
      }),
    );
  }
  return addEmbeddedChartsBatch(spreadsheetId, chartPayloads, config);
}

const MATRIX_2D_CONTRACT_GUIDE =
  'Yêu cầu mảng 2 chiều [[col1, ...], [val1, ...]] (dùng etl.etl_transform với outputMode="matrix_2d" hoặc xuất Python list[list]; không bọc trong {header, rows} hay [{...}]).';
const MAX_BATCH_MATRIX_COLUMNS = 1_000;
const MAX_BATCH_MATRIX_CELLS = 5_000_000;

function describeInvalidMatrixShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'mảng rỗng []';
    const first = value[0];
    if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
      return 'mảng các object [{...}] (khả năng thiếu outputMode="matrix_2d")';
    }
    return `mảng 1D / phần tử kiểu ${typeof first} thay vì mảng dòng [...]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).slice(0, 5).join(', ');
    return keys ? `JSON object {${keys}}` : 'JSON object {}';
  }
  return `kiểu ${typeof value}`;
}

function assertValidMatrix2D(value: unknown, sourceLabel: string): CellMatrixValue[][] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError(
      `${sourceLabel} không chứa mảng 2D hợp lệ (nhận ${describeInvalidMatrixShape(value)}). ${MATRIX_2D_CONTRACT_GUIDE}`,
    );
  }
  const firstRowLen = Array.isArray(value[0]) ? value[0].length : 0;
  let totalCells = 0;

  for (let i = 0; i < value.length; i++) {
    const row = value[i];
    if (!Array.isArray(row)) {
      throw new ValidationError(
        `${sourceLabel} không phải mảng 2D hợp lệ ở phần tử [${i}] (nhận ${describeInvalidMatrixShape(value)}). ${MATRIX_2D_CONTRACT_GUIDE}`,
      );
    }
    totalCells += row.length;
    if (row.length > MAX_BATCH_MATRIX_COLUMNS) {
      throw new ValidationError(
        `${sourceLabel} có dòng [${i}] dài ${row.length} cột, vượt ngưỡng ${MAX_BATCH_MATRIX_COLUMNS} cột (dấu hiệu còn cột ma XFD của Excel). Hãy dùng etl.etl_transform hoặc cắt đúng số cột dữ liệu.`,
      );
    }
    if (row.length > 256 && firstRowLen > 0 && row.length > firstRowLen * 4 + 32) {
      throw new ValidationError(
        `${sourceLabel} bị lệch cột bất thường ở dòng [${i}] (${row.length} cột so với header ${firstRowLen} cột — dấu hiệu còn cột ma Excel). Hãy cắt gọn mỗi dòng về ${firstRowLen} cột.`,
      );
    }
  }

  if (totalCells > MAX_BATCH_MATRIX_CELLS) {
    throw new ValidationError(
      `${sourceLabel} chứa ${totalCells.toLocaleString("en-US")} ô, vượt ngưỡng an toàn ${MAX_BATCH_MATRIX_CELLS.toLocaleString("en-US")} ô của Google Sheets.`,
    );
  }
  return value as CellMatrixValue[][];
}

async function resolveBatchMatrix(args: BatchUpdateArgs): Promise<CellMatrixValue[][]> {
  const filePath = args.payloadFilePath?.trim();
  const turnId = args.turnId?.trim();
  if (Array.isArray(args.values) && args.values.length > 0) {
    return assertValidMatrix2D(args.values, 'Tham số "values"');
  }
  if (!filePath || !turnId) {
    if (args.values !== undefined) {
      return assertValidMatrix2D(args.values, 'Tham số "values"');
    }
    throw new ValidationError("Cần truyền values (mảng 2D) hoặc cả payloadFilePath + turnId.");
  }
  const loaded = await readTurnJsonFile<unknown>(turnId, filePath);
  return assertValidMatrix2D(loaded, `File "${filePath}"`);
}

async function syncPostWriteSheetState(params: {
  args: BatchUpdateArgs;
  rawMatrix: CellMatrixValue[][];
  startRow: number;
  endRow: number;
  valueInputOption: "USER_ENTERED" | "RAW";
  config: GoogleSheetsConnectionConfig | undefined;
}): Promise<{
  formulaSpansCopied: number;
  dateColumnsFormatted: number;
  footerFormulasExpanded: number;
}> {
  const { args, rawMatrix, startRow, endRow, valueInputOption, config } = params;
  if (!args.sheetName || args.sheetId === undefined) {
    return { formulaSpansCopied: 0, dateColumnsFormatted: 0, footerFormulasExpanded: 0 };
  }

  const batchRequests: Record<string, unknown>[] = [];
  let formulaSpansCopied = 0;

  if (args.writableColumns && args.writableColumns.length > 0) {
    const probeStartRow = startRow > 2 ? startRow - 1 : startRow;
    const probeRows = await readRowsFormulas(args.spreadsheetId, args.sheetName, probeStartRow, startRow, config);
    const prevRowFormulas = startRow > 2 ? (probeRows[0] ?? []) : [];
    const firstWrittenRowFormulas = startRow > 2 ? (probeRows[1] ?? []) : (probeRows[0] ?? []);

    const prevSpans = startRow > 2 ? findFormulaGapSpansFromRow(prevRowFormulas, args.writableColumns) : [];
    const useFirstWrittenAsTemplate = prevSpans.length === 0 && endRow > startRow;
    const activeSpans = useFirstWrittenAsTemplate
      ? findFormulaGapSpansFromRow(firstWrittenRowFormulas, args.writableColumns)
      : prevSpans;
    const sourceRowZero = useFirstWrittenAsTemplate ? startRow - 1 : startRow - 2;
    const destStartRowZero = sourceRowZero + 1;

    for (const span of activeSpans) {
      formulaSpansCopied += 1;
      batchRequests.push({
        copyPaste: {
          source: {
            sheetId: args.sheetId,
            startRowIndex: sourceRowZero,
            endRowIndex: sourceRowZero + 1,
            startColumnIndex: span.startColIndex,
            endColumnIndex: span.endColIndex + 1,
          },
          destination: {
            sheetId: args.sheetId,
            startRowIndex: destStartRowZero,
            endRowIndex: endRow,
            startColumnIndex: span.startColIndex,
            endColumnIndex: span.endColIndex + 1,
          },
          pasteType: "PASTE_FORMULA",
          pasteOrientation: "NORMAL",
        },
      });
    }
  }

  let dateColumnsFormatted = 0;
  if (valueInputOption === "USER_ENTERED") {
    const isoColIndices = detectIsoDateColumnIndices(rawMatrix, args.writableColumns);
    for (const colIdx of isoColIndices) {
      dateColumnsFormatted += 1;
      batchRequests.push({
        repeatCell: {
          range: {
            sheetId: args.sheetId,
            startRowIndex: startRow - 1,
            endRowIndex: endRow,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1,
          },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" },
            },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      });
    }
  }

  await applyPostWriteRequests(args.spreadsheetId, batchRequests, config);

  let footerFormulasExpanded = 0;
  if (args.insertBeforeRow && endRow >= args.insertBeforeRow) {
    const shiftedFooterRow = startRow + rawMatrix.length;
    const footerRows = await readRowsFormulas(args.spreadsheetId, args.sheetName, shiftedFooterRow, shiftedFooterRow + 4, config);
    const quotedTab = quoteA1SheetName(args.sheetName);
    const footerSlices: BatchRangeSlice[] = [];
    for (let offset = 0; offset < footerRows.length; offset++) {
      const targetRow = shiftedFooterRow + offset;
      const updates = computeExpandedFooterUpdates(footerRows[offset] ?? [], startRow, endRow);
      for (const u of updates) {
        footerSlices.push({
          range: `${quotedTab}!${u.columnLetter}${targetRow}`,
          values: [[u.formula]],
        });
      }
    }
    if (footerSlices.length > 0) {
      await batchUpdateRanges(args.spreadsheetId, footerSlices, "USER_ENTERED", config);
      footerFormulasExpanded = footerSlices.length;
    }
  }

  return { formulaSpansCopied, dateColumnsFormatted, footerFormulasExpanded };
}

function resolveBatchTargetRange(
  args: BatchUpdateArgs,
  chunkStartRow: number,
  isFirstChunk: boolean,
): string {
  const trimmedRange = isFirstChunk ? args.range?.trim() : undefined;
  const trimmedSheet = args.sheetName?.trim();
  if (trimmedRange) {
    if (!trimmedRange.includes("!") && trimmedSheet) {
      return `${quoteA1SheetName(trimmedSheet)}!${trimmedRange}`;
    }
    return trimmedRange;
  }
  if (trimmedSheet) {
    return `${quoteA1SheetName(trimmedSheet)}!A${chunkStartRow}`;
  }
  return `Sheet1!A${chunkStartRow}`;
}

function prepareBatchSlices(
  args: BatchUpdateArgs,
  matrixChunk: CellMatrixValue[][],
  chunkStartRow: number,
  isFirstChunk: boolean,
): BatchRangeSlice[] {
  if (args.writableColumns && args.writableColumns.length > 0) {
    if (!args.sheetName) throw new ValidationError("Cần truyền sheetName khi tách ghi theo writableColumns.");
    return splitMatrixByWritableSpans({
      sheetName: args.sheetName,
      startRow: chunkStartRow,
      writableColumns: args.writableColumns,
      matrix: matrixChunk,
    });
  }
  return [{ range: resolveBatchTargetRange(args, chunkStartRow, isFirstChunk), values: matrixChunk }];
}

export function registerGoogleSheetsTools(server: McpServer) {
  // 1. TOOL: GET SPREADSHEET INFO (khám phá — biết có tab nào trước khi đọc/ghi)
  server.registerTool(
    "get_spreadsheet_info",
    {
      description:
        "Lấy tên spreadsheet và danh sách các tab/sheet bên trong (tên, sheetId, số dòng/cột). Dùng khi user hỏi 1 spreadsheet có những tab nào, hoặc cần biết đúng tên tab trước khi gọi read_sheet_values/write_sheet_values/append_sheet_values. KHÔNG dùng để đọc dữ liệu ô cụ thể.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID của spreadsheet — nếu user đưa nguyên URL (VD https://docs.google.com/spreadsheets/d/XXX/edit?gid=123#gid=123), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_spreadsheet_info",
      withAuthContext(PROVIDER, async ({ spreadsheetId }: { spreadsheetId: string }, config: GoogleSheetsConnectionConfig | undefined) => {
        const info = await sheetsFetch<SpreadsheetInfo>(
          `/${spreadsheetId}?fields=properties.title,sheets.properties`,
          config,
        );
        const summary = {
          title: info.properties.title,
          sheets: info.sheets.map((s) => ({
            title: s.properties.title,
            sheetId: s.properties.sheetId,
            rows: s.properties.gridProperties?.rowCount,
            columns: s.properties.gridProperties?.columnCount,
          })),
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: READ SHEET VALUES (dữ liệu thật — nội dung 1 vùng ô cụ thể)
  server.registerTool(
    "read_sheet_values",
    {
      description:
        "Đọc dữ liệu THẬT trong 1 vùng ô (range) của spreadsheet, VD 'Sheet1!A1:D10'. Cần biết đúng tên tab — nếu chưa chắc, gọi get_spreadsheet_info trước.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID của spreadsheet — nếu user đưa nguyên URL (VD https://docs.google.com/spreadsheets/d/XXX/edit?gid=123#gid=123), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
        range: z.string().describe("Vùng ô dạng A1 notation, VD 'Sheet1!A1:D10' hoặc 'Sheet1' để lấy cả tab"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "read_sheet_values",
      withAuthContext(PROVIDER, async ({ spreadsheetId, range }: { spreadsheetId: string; range: string }, config: GoogleSheetsConnectionConfig | undefined) => {
        const result = await sheetsFetch<ValuesResponse>(`/${spreadsheetId}/values/${encodeURIComponent(range)}`, config);
        return { content: [{ type: "text" as const, text: JSON.stringify(result.values ?? [], null, 2) }] };
      }),
    ),
  );

  // 3. TOOL: WRITE SHEET VALUES (hành động — ghi đè dữ liệu thật lên vùng ô)
  server.registerTool(
    "write_sheet_values",
    {
      description:
        "Ghi đè dữ liệu lên 1 vùng ô (range) của spreadsheet, thay thế mọi giá trị cũ trong vùng đó. Đây là hành động THAY ĐỔI dữ liệu thật — chỉ dùng khi user rõ ràng muốn cập nhật/ghi dữ liệu, không tự ý gọi khi chỉ đang hỏi thông tin.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID của spreadsheet — nếu user đưa nguyên URL (VD https://docs.google.com/spreadsheets/d/XXX/edit?gid=123#gid=123), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
        range: z.string().describe("Vùng ô bắt đầu ghi, VD 'Sheet1!A1'"),
        values: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean()])))
          .describe("Dữ liệu dạng bảng 2 chiều (mỗi phần tử con là 1 dòng), VD [['Tên','Tuổi'],['An',20]]"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "write_sheet_values",
      withAuthContext(
        PROVIDER,
        async (
          { spreadsheetId, range, values }: { spreadsheetId: string; range: string; values: CellValue[][] },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          await sheetsFetch(`/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`, config, {
            method: "PUT",
            body: JSON.stringify({ range, values }),
          });
          return { content: [{ type: "text" as const, text: `Đã ghi dữ liệu vào ${range}` }] };
        },
      ),
    ),
  );

  // 4. TOOL: APPEND SHEET VALUES (hành động — thêm dòng mới, KHÔNG ghi đè dữ liệu cũ)
  server.registerTool(
    "append_sheet_values",
    {
      description:
        "Thêm dòng dữ liệu mới vào CUỐI 1 tab/vùng của spreadsheet, không ghi đè dữ liệu đã có. Dùng khi user muốn thêm bản ghi mới (VD thêm 1 dòng log, 1 đơn hàng) mà không muốn mất dữ liệu cũ.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID của spreadsheet — nếu user đưa nguyên URL (VD https://docs.google.com/spreadsheets/d/XXX/edit?gid=123#gid=123), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
        range: z.string().describe("Tab/vùng để append vào, VD 'Sheet1' hoặc 'Sheet1!A1'"),
        values: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean()])))
          .describe("Dữ liệu dạng bảng 2 chiều (mỗi phần tử con là 1 dòng mới)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "append_sheet_values",
      withAuthContext(
        PROVIDER,
        async (
          { spreadsheetId, range, values }: { spreadsheetId: string; range: string; values: CellValue[][] },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          await sheetsFetch(
            `/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
            config,
            { method: "POST", body: JSON.stringify({ values }) },
          );
          return { content: [{ type: "text" as const, text: `Đã thêm ${values.length} dòng vào ${range}` }] };
        },
      ),
    ),
  );

  // 5. TOOL: CREATE SPREADSHEET (hành động — tạo spreadsheet MỚI HOÀN TOÀN,
  // không phải sửa spreadsheet có sẵn — trước đây KHÔNG tồn tại tool này,
  // khiến model phải tự bịa spreadsheetId để gọi read/write/append_sheet_values,
  // luôn 404 — cùng lỗi đã gặp và sửa ở google_docs.ts::create_document.)
  server.registerTool(
    "create_spreadsheet",
    {
      description:
        "Tạo 1 Google Spreadsheet MỚI HOÀN TOÀN với tiêu đề (và tuỳ chọn tên tab đầu tiên), trả về spreadsheetId + link. Dùng khi user muốn TẠO spreadsheet mới. KHÔNG dùng read/write/append_sheet_values cho việc này — các tool đó chỉ sửa được spreadsheet ĐÃ TỒN TẠI (cần spreadsheetId thật), không tạo mới được.",
      inputSchema: {
        title: z.string().describe("Tiêu đề của spreadsheet mới"),
        sheetTitle: z.string().optional().describe("Tên tab đầu tiên, mặc định 'Sheet1' nếu không truyền"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "create_spreadsheet",
      withAuthContext(
        PROVIDER,
        async ({ title, sheetTitle }: { title: string; sheetTitle?: string }, config: GoogleSheetsConnectionConfig | undefined) => {
          const spreadsheet = await sheetsFetch<CreatedSpreadsheet>("", config, {
            method: "POST",
            body: JSON.stringify({
              properties: { title },
              sheets: sheetTitle ? [{ properties: { title: sheetTitle } }] : undefined,
            }),
          });
          if (!spreadsheet.spreadsheetId) {
            throw new Error("Google Sheets API không trả về spreadsheetId sau khi tạo spreadsheet");
          }
          return {
            content: [{ type: "text" as const, text: `Đã tạo spreadsheet "${title}": ${spreadsheet.spreadsheetUrl ?? spreadsheet.spreadsheetId}` }],
          };
        },
      ),
    ),
  );

  // 6. TOOL: GET SHEET STRUCTURE (soát tổng thể format, merges, header đa tầng, nhiều tab)
  server.registerTool(
    "get_sheet_structure",
    {
      description:
        "Quét tổng thể cấu trúc & định dạng của 1 hoặc nhiều tab Google Sheet thật (merges, banner, header đa tầng, cột công thức xen kẽ cần khóa, Data Validation dropdown, dòng dữ liệu cuối và ranh giới footer). BẮT BUỘC gọi trước khi map/ghi ETL để tránh ghi đè công thức.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID spreadsheet (đoạn giữa /d/ và /edit)"),
        sheetName: z.string().optional().describe("Tên 1 tab cần soi (mặc định tab đầu tiên)"),
        sheetNames: z.array(z.string()).max(5).optional().describe("Danh sách nhiều tab cần soi cùng lúc (tối đa 5 tab)"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_sheet_structure",
      withAuthContext(
        PROVIDER,
        async (
          { spreadsheetId, sheetName, sheetNames }: { spreadsheetId: string; sheetName?: string; sheetNames?: string[] },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          if (sheetNames && sheetNames.length > 0) {
            const sheets = await Promise.all(
              sheetNames.map(async (tab) => {
                const { overview, targetSheet, tailValues, tailStartRow } = await fetchSheetOverviewGrid(spreadsheetId, tab, config);
                return analyzeSheetLayout({ spreadsheetId, overview, targetSheet, tailValues, tailStartRow });
              }),
            );
            return { content: [{ type: "text" as const, text: JSON.stringify({ spreadsheetId, sheets }, null, 2) }] };
          }
          const { overview, targetSheet, tailValues, tailStartRow } = await fetchSheetOverviewGrid(spreadsheetId, sheetName, config);
          const structure = analyzeSheetLayout({ spreadsheetId, overview, targetSheet, tailValues, tailStartRow });
          return { content: [{ type: "text" as const, text: JSON.stringify(structure, null, 2) }] };
        },
      ),
    ),
  );

  // 7. TOOL: BATCH UPDATE VALUES (ghi multi-range atomic + chia chunk lớn + chèn dòng trước ranh giới footer)
  server.registerTool(
    "batch_update_values",
    {
      description:
        "Ghi dữ liệu hàng loạt lên Google Sheet (values:batchUpdate, tự chia chunk khi dữ liệu lớn). Hỗ trợ truyền mảng 2D inline (`values`, ưu tiên cho bảng <= 200 dòng) hoặc file JSON ở `/tmp/artifacts/{turnId}/`, `createSheetIfMissing=true` để tự tạo tab mới, tùy chọn `charts` (1..6 biểu đồ native) để GỘP TẠO TAB + GHI BẢNG + CHÈN BIỂU ĐỒ TRONG ĐÚNG 1 LỆNH DUY NHẤT, tự tách dải cột rời (`writableColumns`) và chèn dòng trống trước footer (`insertBeforeRow`).",
      inputSchema: {
        spreadsheetId: z.string().describe("ID spreadsheet đích"),
        sheetName: z.string().optional().describe("Tên tab đích (bắt buộc nếu dùng writableColumns)"),
        startRow: z.number().int().min(1).optional().describe("Dòng bắt đầu ghi (1-based, vd firstEmptyRowIndex)"),
        range: z.string().optional().describe("Range A1 đơn giản nếu không tách writableColumns"),
        values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).optional(),
        payloadFilePath: z.string().optional().describe("Tên/đường dẫn file JSON mảng 2D trong /tmp/artifacts/{turnId}/"),
        turnId: z.string().optional().describe("ID turn chứa payloadFilePath"),
        writableColumns: z.array(z.string()).optional().describe("Danh sách cột được ghi, vd ['B','D','E'] — tự tách dải nhảy qua cột công thức"),
        insertBeforeRow: z.number().int().min(1).optional().describe("Dòng footer cần đẩy xuống trước khi ghi"),
        sheetId: z.number().int().min(0).optional().describe("sheetId số nguyên (bắt buộc khi dùng insertBeforeRow)"),
        valueInputOption: z.enum(["USER_ENTERED", "RAW"]).optional(),
        createSheetIfMissing: z.boolean().optional().describe("Tự tạo tab sheetName mới nếu chưa tồn tại (mặc định false)"),
        formatHeaderRow: z.boolean().optional().describe("In đậm + tô nền nhẹ dòng startRow và auto-fit độ rộng cột sau khi ghi"),
        freezeHeaderRow: z.boolean().optional().describe("Đóng băng (freeze) tới dòng startRow sau khi ghi"),
        charts: z.array(chartEntrySchema).min(1).max(6).optional().describe("Tùy chọn chèn luôn 1..6 biểu đồ native từ dữ liệu vừa ghi trong cùng 1 lần duyệt (sourceSheetName/targetSheetName mặc định là sheetName đang ghi)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: { safeWhenArgsTrue: ["createSheetIfMissing"] },
    },
    withErrorHandling(
      "batch_update_values",
      withAuthContext(PROVIDER, async (args: BatchUpdateArgs, config: GoogleSheetsConnectionConfig | undefined) => {
        const rawMatrix = await resolveBatchMatrix(args);
        const startRow = args.startRow ?? 2;
        const maxMatrixCols = Math.max(1, ...rawMatrix.map((r) => r.length));
        const gridNeeds = computeNeededGridDimensions({
          sheetName: args.sheetName,
          range: args.range,
          startRow,
          matrixRowCount: rawMatrix.length,
          matrixColCount: maxMatrixCols,
          writableColumns: args.writableColumns,
          insertBeforeRow: args.insertBeforeRow,
        });
        const gridEnsured = await ensureSheetTabAndGridCapacity({
          spreadsheetId: args.spreadsheetId,
          sheetName: gridNeeds.sheetName,
          sheetId: args.sheetId,
          neededRows: gridNeeds.neededRows,
          neededCols: gridNeeds.neededCols,
          createIfMissing: args.createSheetIfMissing,
          config,
        });
        const effectiveSheetId = args.sheetId ?? gridEnsured.sheetId;
        const effectiveSheetName = args.sheetName ?? gridEnsured.title;
        if (args.insertBeforeRow && startRow + rawMatrix.length - 1 >= args.insertBeforeRow) {
          await insertRowsBeforeIndex(args.spreadsheetId, effectiveSheetId, args.insertBeforeRow, startRow + rawMatrix.length - args.insertBeforeRow, config);
        }

        const valueInputOption = args.valueInputOption ?? "USER_ENTERED";
        const matrix = normalizeMatrixForUserEntered(rawMatrix, valueInputOption);
        const colsPerRow = args.writableColumns?.length || matrix[0]?.length || 1;
        const chunkSize = calculateBatchChunkSize(colsPerRow);
        const updatedRanges: string[] = [];
        let totalUpdatedRows = 0;
        let totalUpdatedColumns = 0;
        let totalUpdatedCells = 0;
        let chunksExecuted = 0;

        for (let offset = 0; offset < matrix.length; offset += chunkSize) {
          const chunk = matrix.slice(offset, offset + chunkSize);
          const slices = prepareBatchSlices(args, chunk, startRow + offset, offset === 0);
          const apiResult = await batchUpdateRanges(args.spreadsheetId, slices, valueInputOption, config);
          chunksExecuted += 1;
          for (const slice of slices) updatedRanges.push(slice.range);
          totalUpdatedRows += apiResult.totalUpdatedRows ?? chunk.length;
          totalUpdatedColumns = Math.max(totalUpdatedColumns, apiResult.totalUpdatedColumns ?? (chunk[0]?.length ?? 0));
          totalUpdatedCells += apiResult.totalUpdatedCells ?? 0;
        }

        const endRow = startRow + matrix.length - 1;
        const shouldSyncPostWrite = args.sheetName !== undefined && args.sheetId !== undefined;
        let postWrite = { formulaSpansCopied: 0, dateColumnsFormatted: 0, footerFormulasExpanded: 0 };
        if (shouldSyncPostWrite) {
          postWrite = await syncPostWriteSheetState({
            args: { ...args, sheetId: effectiveSheetId, sheetName: effectiveSheetName },
            rawMatrix,
            startRow,
            endRow,
            valueInputOption,
            config,
          });
        }

        if (args.formatHeaderRow || args.freezeHeaderRow) {
          const fmtReqs = buildHeaderFormattingRequests({
            sheetId: effectiveSheetId,
            headerRowOneBased: startRow,
            columnCount: maxMatrixCols,
            formatHeaderRow: args.formatHeaderRow,
            freezeHeaderRow: args.freezeHeaderRow,
          });
          await applyPostWriteRequests(args.spreadsheetId, fmtReqs, config);
        }

        const chartsCreated =
          args.charts && args.charts.length > 0
            ? await createEmbeddedChartsFromSpecs({
                spreadsheetId: args.spreadsheetId,
                items: args.charts,
                defaultSourceSheetName: effectiveSheetName,
                defaultTargetSheetName: effectiveSheetName,
                createTargetSheetIfMissing: args.createSheetIfMissing,
                config,
              })
            : [];

        const resultPayload: Record<string, unknown> = {
          spreadsheetId: args.spreadsheetId,
          sheetName: effectiveSheetName,
          sheetId: effectiveSheetId,
          updatedRanges,
          updatedRows: totalUpdatedRows,
          updatedColumns: totalUpdatedColumns,
          updatedCells: totalUpdatedCells,
        };
        if (gridEnsured.createdSheet) resultPayload.createdSheet = true;
        if (gridEnsured.expandedRows > 0) resultPayload.expandedRows = gridEnsured.expandedRows;
        if (gridEnsured.expandedCols > 0) resultPayload.expandedCols = gridEnsured.expandedCols;
        if (chunksExecuted > 1) resultPayload.chunksExecuted = chunksExecuted;
        if (postWrite.formulaSpansCopied > 0) {
          resultPayload.formulaSpansCopied = postWrite.formulaSpansCopied;
        }
        if (postWrite.dateColumnsFormatted > 0) {
          resultPayload.dateColumnsFormatted = postWrite.dateColumnsFormatted;
        }
        if (postWrite.footerFormulasExpanded > 0) {
          resultPayload.footerFormulasExpanded = postWrite.footerFormulasExpanded;
        }
        if (chartsCreated.length > 0) {
          resultPayload.chartsCreated = chartsCreated;
        }

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(resultPayload, null, 2),
          }],
        };
      }),
    ),
  );

  // 8. TOOL: CREATE SHEET TAB
  server.registerTool(
    "create_sheet_tab",
    {
      description: "Tạo 1 tab/sheet mới bên trong spreadsheet Google Sheets đã tồn tại.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID của spreadsheet đích"),
        title: z.string().describe("Tên tab mới cần tạo (vd 'Biểu đồ')"),
        rowCount: z.number().int().min(100).max(100_000).optional(),
        columnCount: z.number().int().min(10).max(500).optional(),
        frozenRowCount: z.number().int().min(0).max(20).optional(),
        ignoreIfExists: z.boolean().optional().describe("Trả thông tin tab cũ nếu đã tồn tại thay vì báo lỗi"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "create_sheet_tab",
      withAuthContext(
        PROVIDER,
        async (
          args: { spreadsheetId: string; title: string; rowCount?: number; columnCount?: number; frozenRowCount?: number; ignoreIfExists?: boolean },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          const tab = await addSheetTab({ ...args, config });
          return { content: [{ type: "text" as const, text: JSON.stringify(tab, null, 2) }] };
        },
      ),
    ),
  );

  // 9. TOOL: DELETE SHEET TAB
  server.registerTool(
    "delete_sheet_tab",
    {
      description: "Xóa 1 tab/sheet trong spreadsheet Google Sheets theo sheetName hoặc sheetId (chặn xóa tab cuối cùng).",
      inputSchema: {
        spreadsheetId: z.string().describe("ID spreadsheet"),
        sheetName: z.string().optional().describe("Tên tab cần xóa"),
        sheetId: z.number().int().min(0).optional().describe("sheetId số nguyên của tab cần xóa"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "delete_sheet_tab",
      withAuthContext(
        PROVIDER,
        async (
          args: { spreadsheetId: string; sheetName?: string; sheetId?: number },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          if (args.sheetId === undefined && !args.sheetName?.trim()) {
            throw new ValidationError("Cần truyền sheetName hoặc sheetId của tab muốn xóa.");
          }
          const res = await deleteSheetTab({ ...args, config });
          return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }] };
        },
      ),
    ),
  );

  // 10. TOOL: CLEAR SHEET RANGE
  server.registerTool(
    "clear_sheet_range",
    {
      description: "Xóa giá trị (giữ nguyên định dạng/dropdown/công thức ngoài vùng) trong 1 vùng ô A1, vd 'Bao_Cao_Doi_Soat!A7:H2428'.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID spreadsheet"),
        range: z.string().describe("Vùng A1 cần xóa sạch giá trị"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "clear_sheet_range",
      withAuthContext(
        PROVIDER,
        async ({ spreadsheetId, range }: { spreadsheetId: string; range: string }, config: GoogleSheetsConnectionConfig | undefined) => {
          const res = await clearSheetValues(spreadsheetId, range, config);
          return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }] };
        },
      ),
    ),
  );

  // 11. TOOL: ADD EMBEDDED NATIVE CHARTS (1..6 charts trong 1 lệnh batchUpdate)
  server.registerTool(
    "add_chart",
    {
      description:
        "Chèn 1 hoặc tối đa 6 biểu đồ tương tác native của Google Sheets (COLUMN, BAR, LINE, AREA, PIE) từ dữ liệu số đã ghi trên sheet. Có thể tự tạo tab đích khi truyền createTargetSheetIfMissing=true.",
      inputSchema: {
        spreadsheetId: z.string().describe("ID spreadsheet"),
        title: z.string().optional(),
        chartType: z.enum(["COLUMN", "BAR", "LINE", "AREA", "PIE"]).optional(),
        domainRange: z.string().optional(),
        seriesRanges: z.array(z.string()).min(1).max(6).optional(),
        sourceSheetName: z.string().optional(),
        targetSheetName: z.string().optional(),
        anchorCell: z.string().optional(),
        hasHeaderRow: z.boolean().optional(),
        widthPixels: z.number().int().min(200).max(1600).optional(),
        heightPixels: z.number().int().min(150).max(1200).optional(),
        charts: z.array(chartEntrySchema).min(1).max(6).optional().describe("Mảng nhiều biểu đồ cần chèn cùng 1 lần duyệt"),
        createTargetSheetIfMissing: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "add_chart",
      withAuthContext(
        PROVIDER,
        async (
          args: Partial<ChartSpecInput> & { spreadsheetId: string; charts?: ChartSpecInput[]; createTargetSheetIfMissing?: boolean },
          config: GoogleSheetsConnectionConfig | undefined,
        ) => {
          let items: ChartSpecInput[] = [];
          if (args.charts && args.charts.length > 0) {
            items = args.charts;
          } else if (args.title && args.chartType && args.domainRange && args.seriesRanges) {
            items = [{
              title: args.title,
              chartType: args.chartType,
              domainRange: args.domainRange,
              seriesRanges: args.seriesRanges,
              sourceSheetName: args.sourceSheetName,
              targetSheetName: args.targetSheetName,
              anchorCell: args.anchorCell,
              hasHeaderRow: args.hasHeaderRow,
              widthPixels: args.widthPixels,
              heightPixels: args.heightPixels,
            }];
          }
          if (items.length === 0) {
            throw new ValidationError("Cần truyền `charts` hoặc đủ `title`, `chartType`, `domainRange`, `seriesRanges`.");
          }
          const chartsCreated = await createEmbeddedChartsFromSpecs({
            spreadsheetId: args.spreadsheetId,
            items,
            createTargetSheetIfMissing: args.createTargetSheetIfMissing,
            config,
          });
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ spreadsheetId: args.spreadsheetId, chartsCreated }, null, 2) }],
          };
        },
      ),
    ),
  );

  // 12. PROMPT: FORMAT SHEET DATA
  server.registerPrompt(
    "format_sheet_data",
    {
      description: "Format unstructured text into structured table data for Sheets",
    },
    () => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: "Please extract the key information from the following text and format it into a 2D JSON array suitable for the write_sheet_values tool."
          }
        }]
      };
    }
  );
}
