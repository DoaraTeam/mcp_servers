import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockSheetsFetch = vi.hoisted(() => vi.fn());
const mockFetchSheetOverviewGrid = vi.hoisted(() => vi.fn());
const mockInsertRowsBeforeIndex = vi.hoisted(() => vi.fn());
const mockBatchUpdateRanges = vi.hoisted(() => vi.fn());
const mockReadRowsFormulas = vi.hoisted(() => vi.fn());
const mockApplyPostWriteRequests = vi.hoisted(() => vi.fn());
const mockEnsureSheetTabAndGridCapacity = vi.hoisted(() => vi.fn());
const mockAddSheetTab = vi.hoisted(() => vi.fn());
const mockDeleteSheetTab = vi.hoisted(() => vi.fn());
const mockClearSheetValues = vi.hoisted(() => vi.fn());
const mockAddEmbeddedChartsBatch = vi.hoisted(() => vi.fn());
const mockReadTurnJsonFile = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_sheets/utils/google-sheets-client.js", () => ({
  sheetsFetch: mockSheetsFetch,
  fetchSheetOverviewGrid: mockFetchSheetOverviewGrid,
  insertRowsBeforeIndex: mockInsertRowsBeforeIndex,
  batchUpdateRanges: mockBatchUpdateRanges,
  readRowsFormulas: mockReadRowsFormulas,
  applyPostWriteRequests: mockApplyPostWriteRequests,
  ensureSheetTabAndGridCapacity: mockEnsureSheetTabAndGridCapacity,
  addSheetTab: mockAddSheetTab,
  deleteSheetTab: mockDeleteSheetTab,
  clearSheetValues: mockClearSheetValues,
  addEmbeddedChartsBatch: mockAddEmbeddedChartsBatch,
}));

vi.mock("@/core/turn-artifacts.js", () => ({
  readTurnJsonFile: mockReadTurnJsonFile,
}));

import { registerGoogleSheetsTools } from "@/tools/google_sheets/google_sheets.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: { destructiveWhenArgsPresent?: string[]; safeWhenArgsTrue?: string[] };
};

function registerAndCapture() {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
    // registerGoogleSheetsTools() cũng đăng ký 1 prompt (không liên quan tới
    // các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerGoogleSheetsTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
  mockReadRowsFormulas.mockResolvedValue([]);
  mockApplyPostWriteRequests.mockResolvedValue(undefined);
  mockEnsureSheetTabAndGridCapacity.mockResolvedValue({
    sheetId: 0,
    title: "Sheet1",
    expandedRows: 0,
    expandedCols: 0,
    createdSheet: false,
  });
});

describe("get_spreadsheet_info", () => {
  it("maps the raw spreadsheet response into a compact summary", async () => {
    mockSheetsFetch.mockResolvedValue({
      properties: { title: "Budget" },
      sheets: [{ properties: { sheetId: 0, title: "Sheet1", gridProperties: { rowCount: 100, columnCount: 10 } } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_spreadsheet_info")!({ spreadsheetId: "sheet-1" }, EXTRA);

    expect(mockSheetsFetch).toHaveBeenCalledWith("/sheet-1?fields=properties.title,sheets.properties", { access_token: "at-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual({
      title: "Budget",
      sheets: [{ title: "Sheet1", sheetId: 0, rows: 100, columns: 10 }],
    });
  });
});

describe("read_sheet_values", () => {
  it("returns the values array from the range response", async () => {
    mockSheetsFetch.mockResolvedValue({ range: "Sheet1!A1:B2", values: [["Name", "Age"], ["An", 20]] });

    const { tools } = registerAndCapture();
    const result = await tools.get("read_sheet_values")!({ spreadsheetId: "sheet-1", range: "Sheet1!A1:B2" }, EXTRA);

    expect(mockSheetsFetch).toHaveBeenCalledWith("/sheet-1/values/Sheet1!A1%3AB2", { access_token: "at-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([["Name", "Age"], ["An", 20]]);
  });

  it("returns an empty array when the range has no values", async () => {
    mockSheetsFetch.mockResolvedValue({ range: "Sheet1!A1:B2" });

    const { tools } = registerAndCapture();
    const result = await tools.get("read_sheet_values")!({ spreadsheetId: "sheet-1", range: "Sheet1!A1:B2" }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });
});

describe("write_sheet_values", () => {
  it("PUTs the range and values with valueInputOption=USER_ENTERED", async () => {
    mockSheetsFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("write_sheet_values")!(
      { spreadsheetId: "sheet-1", range: "Sheet1!A1", values: [["Name", "Age"], ["An", 20]] },
      EXTRA,
    );

    expect(mockSheetsFetch).toHaveBeenCalledWith(
      "/sheet-1/values/Sheet1!A1?valueInputOption=USER_ENTERED",
      { access_token: "at-abc" },
      { method: "PUT", body: JSON.stringify({ range: "Sheet1!A1", values: [["Name", "Age"], ["An", 20]] }) },
    );
    expect(result.content[0].text).toBe("Đã ghi dữ liệu vào Sheet1!A1");
  });
});

describe("append_sheet_values", () => {
  it("POSTs to the :append endpoint and reports how many rows were added", async () => {
    mockSheetsFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("append_sheet_values")!(
      { spreadsheetId: "sheet-1", range: "Sheet1", values: [["An", 20]] },
      EXTRA,
    );

    expect(mockSheetsFetch).toHaveBeenCalledWith(
      "/sheet-1/values/Sheet1:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS",
      { access_token: "at-abc" },
      { method: "POST", body: JSON.stringify({ values: [["An", 20]] }) },
    );
    expect(result.content[0].text).toBe("Đã thêm 1 dòng vào Sheet1");
  });
});

describe("create_spreadsheet", () => {
  it("POSTs title (and optional first sheet title) and returns the spreadsheet link", async () => {
    mockSheetsFetch.mockResolvedValue({ spreadsheetId: "new-1", spreadsheetUrl: "https://docs.google.com/spreadsheets/d/new-1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_spreadsheet")!({ title: "Budget 2026", sheetTitle: "Jan" }, EXTRA);

    expect(mockSheetsFetch).toHaveBeenCalledWith("", { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({ properties: { title: "Budget 2026" }, sheets: [{ properties: { title: "Jan" } }] }),
    });
    expect(result.content[0].text).toBe('Đã tạo spreadsheet "Budget 2026": https://docs.google.com/spreadsheets/d/new-1');
  });

  it("omits the sheets array when no sheetTitle is given", async () => {
    mockSheetsFetch.mockResolvedValue({ spreadsheetId: "new-1", spreadsheetUrl: "u" });

    const { tools } = registerAndCapture();
    await tools.get("create_spreadsheet")!({ title: "Budget 2026" }, EXTRA);

    const body = JSON.parse((mockSheetsFetch.mock.calls[0]![2] as { body: string }).body);
    expect(body.sheets).toBeUndefined();
  });

  it("throws when the Sheets API does not return a spreadsheetId", async () => {
    mockSheetsFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("create_spreadsheet")!({ title: "Budget 2026" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không trả về spreadsheetId");
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'google_sheets' using the caller's ownerId", async () => {
    mockSheetsFetch.mockResolvedValue({ properties: { title: "x" }, sheets: [] });

    const { tools } = registerAndCapture();
    await tools.get("get_spreadsheet_info")!({ spreadsheetId: "s" }, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "google_sheets");
  });

  it("fails cleanly (isError, no crash) when the Sheets API call itself throws", async () => {
    mockSheetsFetch.mockRejectedValue(new Error("Google Sheets API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("get_spreadsheet_info")!({ spreadsheetId: "s" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["get_spreadsheet_info", "read_sheet_values"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks write/delete/clear tools with destructiveHint: true and safe create/append/chart tools with destructiveHint: false", () => {
    const { configs } = registerAndCapture();

    for (const name of ["write_sheet_values", "delete_sheet_tab", "clear_sheet_range"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
    for (const name of ["append_sheet_values", "create_spreadsheet", "create_sheet_tab", "add_chart"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    }
  });
});

describe("get_sheet_structure & batch_update_values", () => {
  it("scans sheet overview grid and returns protected formula & writable columns", async () => {
    const targetSheet = {
      properties: { sheetId: 7, title: "Ledger", index: 0, gridProperties: { rowCount: 100, columnCount: 4 } },
      data: [{
        startRow: 0,
        rowData: [
          { values: [{ formattedValue: "Date" }, { formattedValue: "Amount" }, { formattedValue: "VAT" }] },
          { values: [{ formattedValue: "2026-01-01" }, { userEnteredValue: { numberValue: 100 } }, { userEnteredValue: { formulaValue: "=B2*0.1" } }] },
        ],
      }],
    };
    mockFetchSheetOverviewGrid.mockResolvedValue({
      overview: { properties: { title: "Invoices" }, sheets: [targetSheet] },
      targetSheet,
      tailValues: [["2026-01-01", 100, 10]],
      tailStartRow: 2,
    });

    const { tools } = registerAndCapture();
    const res = await tools.get("get_sheet_structure")!({ spreadsheetId: "ss-1", sheetName: "Ledger" }, EXTRA);
    const structure = JSON.parse(res.content[0].text);
    expect(structure.writableColumns).toEqual(["A", "B"]);
    expect(structure.protectedFormulaColumns[0].columnLetter).toBe("C");
  });

  it("reads matrix from turn artifacts, inserts rows before TOTAL, and sends multi-range batchUpdate", async () => {
    mockReadTurnJsonFile.mockResolvedValue([["2026-01-02", 500], ["2026-01-03", 700]]);
    mockInsertRowsBeforeIndex.mockResolvedValue(undefined);
    mockBatchUpdateRanges.mockResolvedValue({ spreadsheetId: "ss-1", totalUpdatedRows: 2, totalUpdatedColumns: 2, totalUpdatedCells: 4 });

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "Ledger",
        sheetId: 7,
        startRow: 5,
        insertBeforeRow: 6,
        payloadFilePath: "transformed_matrix.json",
        turnId: "turn-55",
        writableColumns: ["A", "C"],
      },
      EXTRA,
    );

    expect(mockReadTurnJsonFile).toHaveBeenCalledWith("turn-55", "transformed_matrix.json");
    expect(mockInsertRowsBeforeIndex).toHaveBeenCalledWith("ss-1", 7, 6, 1, { access_token: "at-abc" });
    expect(mockBatchUpdateRanges).toHaveBeenCalledWith(
      "ss-1",
      [
        { range: "'Ledger'!A5:A6", values: [["2026-01-02"], ["2026-01-03"]] },
        { range: "'Ledger'!C5:C6", values: [[500], [700]] },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );
    expect(JSON.parse(res.content[0].text).updatedRanges).toEqual(["'Ledger'!A5:A6", "'Ledger'!C5:C6"]);
  });

  it("marks get_sheet_structure (readOnly) and batch_update_values (destructive with _meta.safeWhenArgsTrue)", () => {
    const { configs } = registerAndCapture();
    expect(configs.get("get_sheet_structure")?.annotations).toEqual({ readOnlyHint: true });
    expect(configs.get("batch_update_values")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(configs.get("batch_update_values")?._meta).toEqual({ safeWhenArgsTrue: ["createSheetIfMissing"] });
  });

  it("supports inspecting multiple tabs in a single get_sheet_structure call via sheetNames", async () => {
    const tabA = {
      properties: { sheetId: 1, title: "Orders", index: 0, gridProperties: { rowCount: 20, columnCount: 2 } },
      data: [{ startRow: 0, rowData: [{ values: [{ formattedValue: "ID" }, { formattedValue: "Qty" }] }] }],
    };
    const tabB = {
      properties: { sheetId: 2, title: "Catalog", index: 1, gridProperties: { rowCount: 20, columnCount: 2 } },
      data: [{ startRow: 0, rowData: [{ values: [{ formattedValue: "SKU" }, { formattedValue: "Price" }] }] }],
    };
    mockFetchSheetOverviewGrid
      .mockResolvedValueOnce({ overview: { properties: { title: "WB" }, sheets: [tabA, tabB] }, targetSheet: tabA })
      .mockResolvedValueOnce({ overview: { properties: { title: "WB" }, sheets: [tabA, tabB] }, targetSheet: tabB });

    const { tools } = registerAndCapture();
    const res = await tools.get("get_sheet_structure")!(
      { spreadsheetId: "ss-1", sheetNames: ["Orders", "Catalog"] },
      EXTRA,
    );
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.sheets).toHaveLength(2);
    expect(parsed.sheets.map((s: { activeSheet: { title: string } }) => s.activeSheet.title)).toEqual(["Orders", "Catalog"]);
  });

  it("chunks large batch_update_values payloads into <= 1500-row API requests while inserting footer buffer once", async () => {
    const bigMatrix = Array.from({ length: 1600 }, (_, i) => [`ORD-${i + 1}`, i + 1]);
    mockReadTurnJsonFile.mockResolvedValue(bigMatrix);
    mockInsertRowsBeforeIndex.mockResolvedValue(undefined);
    mockBatchUpdateRanges
      .mockResolvedValueOnce({ spreadsheetId: "ss-1", totalUpdatedRows: 1500, totalUpdatedColumns: 2, totalUpdatedCells: 3000 })
      .mockResolvedValueOnce({ spreadsheetId: "ss-1", totalUpdatedRows: 100, totalUpdatedColumns: 2, totalUpdatedCells: 200 });

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "Ledger",
        sheetId: 7,
        startRow: 4,
        insertBeforeRow: 5,
        payloadFilePath: "big.json",
        turnId: "turn-big",
        writableColumns: ["A", "C"],
      },
      EXTRA,
    );

    expect(mockInsertRowsBeforeIndex).toHaveBeenCalledTimes(1);
    expect(mockBatchUpdateRanges).toHaveBeenCalledTimes(2);
    const body = JSON.parse(res.content[0].text);
    expect(body.updatedRows).toBe(1600);
    expect(body.updatedCells).toBe(3200);
    expect(body.chunksExecuted).toBe(2);
  });

  it("preserves leading-zero strings, copies template formulas via PASTE_FORMULA, applies DATE format, and expands footer SUM", async () => {
    mockReadTurnJsonFile.mockResolvedValue([
      ["2026-12-06", "0826441582", 5],
      ["2026-12-07", "0901234567", 2],
    ]);
    mockInsertRowsBeforeIndex.mockResolvedValue(undefined);
    mockBatchUpdateRanges.mockResolvedValue({
      spreadsheetId: "ss-1",
      totalUpdatedRows: 2,
      totalUpdatedColumns: 3,
      totalUpdatedCells: 6,
    });
    // Call 1: probe rows 6..7; Call 2: shifted footer block 9..13
    mockReadRowsFormulas
      .mockResolvedValueOnce([
        ["2026-11-30", "0901000000", 2, "=C6*100", "=D6*0.1"],
        [],
      ])
      .mockResolvedValueOnce([
        ["", "", "=SUM(C6)", "=SUM(D6)", "=SUM(E6)"],
      ]);

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "Report",
        sheetId: 7,
        startRow: 7,
        insertBeforeRow: 7,
        payloadFilePath: "data.json",
        turnId: "turn-post",
        writableColumns: ["A", "B", "C"],
      },
      EXTRA,
    );

    // Leading zeros preserved in first batchUpdateRanges call
    expect(mockBatchUpdateRanges).toHaveBeenNthCalledWith(
      1,
      "ss-1",
      [
        {
          range: "'Report'!A7:C8",
          values: [
            ["2026-12-06", "'0826441582", 5],
            ["2026-12-07", "'0901234567", 2],
          ],
        },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );

    // Post-write batchUpdate sent PASTE_FORMULA for D:E and DATE format for col A
    expect(mockApplyPostWriteRequests).toHaveBeenCalledWith(
      "ss-1",
      [
        {
          copyPaste: {
            source: { sheetId: 7, startRowIndex: 5, endRowIndex: 6, startColumnIndex: 3, endColumnIndex: 5 },
            destination: { sheetId: 7, startRowIndex: 6, endRowIndex: 8, startColumnIndex: 3, endColumnIndex: 5 },
            pasteType: "PASTE_FORMULA",
            pasteOrientation: "NORMAL",
          },
        },
        {
          repeatCell: {
            range: { sheetId: 7, startRowIndex: 6, endRowIndex: 8, startColumnIndex: 0, endColumnIndex: 1 },
            cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" } } },
            fields: "userEnteredFormat.numberFormat",
          },
        },
      ],
      { access_token: "at-abc" },
    );

    // Expanded footer =SUM(...) ranges at row 9
    expect(mockBatchUpdateRanges).toHaveBeenNthCalledWith(
      2,
      "ss-1",
      [
        { range: "'Report'!C9", values: [["=SUM(C6:C8)"]] },
        { range: "'Report'!D9", values: [["=SUM(D6:D8)"]] },
        { range: "'Report'!E9", values: [["=SUM(E6:E8)"]] },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );

    const body = JSON.parse(res.content[0].text);
    expect(body.formulaSpansCopied).toBe(1);
    expect(body.dateColumnsFormatted).toBe(1);
    expect(body.footerFormulasExpanded).toBe(3);
  });

  it("copies formulas from startRow itself when empty template has no prior data row, and expands multi-tier footers", async () => {
    mockReadTurnJsonFile.mockResolvedValue([
      ["1234567890123456", 10],
      ["9876543210987654", 20],
    ]);
    mockInsertRowsBeforeIndex.mockResolvedValue(undefined);
    mockBatchUpdateRanges.mockResolvedValue({
      spreadsheetId: "ss-1",
      totalUpdatedRows: 2,
      totalUpdatedColumns: 2,
      totalUpdatedCells: 4,
    });
    // Row 2 is header (no formulas), Row 3 is first written row (holds template formulas)
    mockReadRowsFormulas
      .mockResolvedValueOnce([
        ["Account", "Amount", "Fee"],
        ["1234567890123456", 10, "=B3*0.05"],
      ])
      // Shifted footer rows starting at row 5 (multi-tier summary)
      .mockResolvedValueOnce([
        ["Cộng", "=SUM(B2:B2)", "=SUM(C2:C2)"],
        ["Thuế", "=B5*0.1", "=SUM(C2:C2)"],
      ]);

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "EmptyTemplate",
        sheetId: 9,
        startRow: 3,
        insertBeforeRow: 3,
        payloadFilePath: "accounts.json",
        turnId: "turn-empty-tpl",
        writableColumns: ["A", "B"],
      },
      EXTRA,
    );

    expect(mockBatchUpdateRanges).toHaveBeenNthCalledWith(
      1,
      "ss-1",
      [
        {
          range: "'EmptyTemplate'!A3:B4",
          values: [
            ["'1234567890123456", 10],
            ["'9876543210987654", 20],
          ],
        },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );
    expect(mockApplyPostWriteRequests).toHaveBeenCalledWith(
      "ss-1",
      [
        {
          copyPaste: {
            source: { sheetId: 9, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 2, endColumnIndex: 3 },
            destination: { sheetId: 9, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 2, endColumnIndex: 3 },
            pasteType: "PASTE_FORMULA",
            pasteOrientation: "NORMAL",
          },
        },
      ],
      { access_token: "at-abc" },
    );
    expect(mockBatchUpdateRanges).toHaveBeenNthCalledWith(
      2,
      "ss-1",
      [
        { range: "'EmptyTemplate'!B5", values: [["=SUM(B2:B4)"]] },
        { range: "'EmptyTemplate'!C5", values: [["=SUM(C2:C4)"]] },
        { range: "'EmptyTemplate'!C6", values: [["=SUM(C2:C4)"]] },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );

    const body = JSON.parse(res.content[0].text);
    expect(body.formulaSpansCopied).toBe(1);
    expect(body.footerFormulasExpanded).toBe(3);
  });

  it("AC-38: rejects {header, rows}, [{...}] object arrays, and 1D arrays from payloadFilePath or values without calling Sheets API", async () => {
    const { tools } = registerAndCapture();
    const handler = tools.get("batch_update_values")!;

    mockReadTurnJsonFile.mockResolvedValueOnce({ header: ["A"], rows: [["1"]] });
    const objRes = await handler(
      { spreadsheetId: "ss-1", payloadFilePath: "transformed_matrix.json", turnId: "turn-56" },
      EXTRA,
    );
    expect(objRes.isError).toBe(true);
    const objErr = JSON.parse(objRes.content[0].text) as { code: string; message: string };
    expect(objErr.code).toBe("VALIDATION_ERROR");
    expect(objErr.message).toContain("JSON object {header, rows}");
    expect(objErr.message).toContain('outputMode="matrix_2d"');

    mockReadTurnJsonFile.mockResolvedValueOnce([{ col: "val" }]);
    const objArrRes = await handler(
      { spreadsheetId: "ss-1", payloadFilePath: "transformed_matrix.json", turnId: "turn-56" },
      EXTRA,
    );
    expect(objArrRes.isError).toBe(true);
    const objArrErr = JSON.parse(objArrRes.content[0].text) as { code: string; message: string };
    expect(objArrErr.code).toBe("VALIDATION_ERROR");
    expect(objArrErr.message).toContain("phần tử [0]");
    expect(objArrErr.message).toContain("mảng các object [{...}]");

    const flatRes = await handler(
      { spreadsheetId: "ss-1", values: ["not-a-row"] as unknown as string[][] },
      EXTRA,
    );
    expect(flatRes.isError).toBe(true);
    const flatErr = JSON.parse(flatRes.content[0].text) as { code: string; message: string };
    expect(flatErr.code).toBe("VALIDATION_ERROR");
    expect(flatErr.message).toContain('Tham số "values"');
    expect(mockBatchUpdateRanges).not.toHaveBeenCalled();
  });

  it("AC-40: rejects >1000 ghost columns, staggered column bloat, and >5M cell payloads before calling Sheets API", async () => {
    const { tools } = registerAndCapture();
    const handler = tools.get("batch_update_values")!;

    mockReadTurnJsonFile.mockResolvedValueOnce([
      Array.from({ length: 33 }, (_, i) => `H${i}`),
      Array.from({ length: 300 }, () => ""),
    ]);
    const ghostRes = await handler(
      { spreadsheetId: "ss-1", payloadFilePath: "transformed_matrix.json", turnId: "turn-57" },
      EXTRA,
    );
    expect(ghostRes.isError).toBe(true);
    const ghostErr = JSON.parse(ghostRes.content[0].text) as { code: string; message: string };
    expect(ghostErr.code).toBe("VALIDATION_ERROR");
    expect(ghostErr.message).toContain("lệch cột bất thường");

    const sharedWideRow = Array.from({ length: 1_000 }, (_, i) => i);
    const hugeMatrix = Array.from({ length: 5_001 }, () => sharedWideRow);
    mockReadTurnJsonFile.mockResolvedValueOnce(hugeMatrix);
    const hugeRes = await handler(
      { spreadsheetId: "ss-1", payloadFilePath: "transformed_matrix.json", turnId: "turn-57" },
      EXTRA,
    );
    expect(hugeRes.isError).toBe(true);
    const hugeErr = JSON.parse(hugeRes.content[0].text) as { code: string; message: string };
    expect(hugeErr.code).toBe("VALIDATION_ERROR");
    expect(hugeErr.message).toContain("5,001,000 ô");
    expect(mockBatchUpdateRanges).not.toHaveBeenCalled();
  });
});

describe("grid auto-expand, tab lifecycle, clear range & add_chart", () => {
  it("expands grid via ensureSheetTabAndGridCapacity before batch_update_values writes 5808 rows", async () => {
    const hugeRows = Array.from({ length: 5808 }, (_, i) => Array.from({ length: 32 }, () => `c-${i}`));
    mockReadTurnJsonFile.mockResolvedValueOnce(hugeRows);
    mockEnsureSheetTabAndGridCapacity.mockResolvedValueOnce({
      sheetId: 35,
      title: "BOM",
      expandedRows: 4246,
      expandedCols: 6,
      createdSheet: true,
    });
    mockBatchUpdateRanges.mockResolvedValue({ totalUpdatedRows: 5808, totalUpdatedColumns: 32, totalUpdatedCells: 185856 });

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "BOM",
        startRow: 1,
        payloadFilePath: "bom_clean_matrix.json",
        turnId: "t-bom",
        createSheetIfMissing: true,
        formatHeaderRow: true,
        freezeHeaderRow: true,
      },
      EXTRA,
    );

    expect(mockEnsureSheetTabAndGridCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ sheetName: "BOM", neededRows: 5808, neededCols: 32, createIfMissing: true }),
    );
    expect(mockApplyPostWriteRequests).toHaveBeenCalled();
    const body = JSON.parse(res.content[0].text);
    expect(body.createdSheet).toBe(true);
    expect(body.expandedRows).toBe(4246);
    expect(body.expandedCols).toBe(6);
  });

  it("supports create_sheet_tab, clear_sheet_range, delete_sheet_tab, and batch add_chart", async () => {
    mockAddSheetTab.mockResolvedValueOnce({ sheetId: 99, title: "Biểu đồ", rowCount: 1000, columnCount: 26, frozenRowCount: 1, alreadyExists: false });
    mockClearSheetValues.mockResolvedValueOnce({ clearedRange: "'BOM'!A2:Z100" });
    mockDeleteSheetTab.mockResolvedValueOnce({ deletedSheetId: 99, deletedTitle: "Biểu đồ" });
    mockEnsureSheetTabAndGridCapacity
      .mockResolvedValueOnce({ sheetId: 99, title: "Biểu đồ", expandedRows: 0, expandedCols: 0, createdSheet: false })
      .mockResolvedValueOnce({ sheetId: 99, title: "Biểu đồ", expandedRows: 0, expandedCols: 0, createdSheet: false });
    mockAddEmbeddedChartsBatch.mockResolvedValueOnce([{ chartId: 700, title: "Top 10 KH" }]);

    const { tools } = registerAndCapture();
    expect(JSON.parse((await tools.get("create_sheet_tab")!({ spreadsheetId: "ss-1", title: "Biểu đồ", frozenRowCount: 1 }, EXTRA)).content[0].text).sheetId).toBe(99);
    expect(JSON.parse((await tools.get("clear_sheet_range")!({ spreadsheetId: "ss-1", range: "'BOM'!A2:Z100" }, EXTRA)).content[0].text).clearedRange).toBe("'BOM'!A2:Z100");
    expect(JSON.parse((await tools.get("delete_sheet_tab")!({ spreadsheetId: "ss-1", sheetName: "Biểu đồ" }, EXTRA)).content[0].text).deletedSheetId).toBe(99);

    const chartRes = await tools.get("add_chart")!(
      {
        spreadsheetId: "ss-1",
        createTargetSheetIfMissing: true,
        charts: [
          { title: "Top 10 KH", chartType: "BAR", domainRange: "'Biểu đồ'!A5:A15", seriesRanges: ["'Biểu đồ'!B5:B15"], anchorCell: "E4" },
        ],
      },
      EXTRA,
    );
    expect(JSON.parse(chartRes.content[0].text).chartsCreated).toEqual([{ chartId: 700, title: "Top 10 KH" }]);
  });

  it("prefixes quoted sheetName onto bare A1 range in batch_update_values so it never overwrites the first tab", async () => {
    mockEnsureSheetTabAndGridCapacity.mockResolvedValueOnce({
      sheetId: 1234,
      title: "thống kê 3",
      expandedRows: 0,
      expandedCols: 0,
      createdSheet: true,
    });
    mockBatchUpdateRanges.mockResolvedValueOnce({
      totalUpdatedRows: 2,
      totalUpdatedColumns: 2,
      totalUpdatedCells: 4,
    });

    const { tools } = registerAndCapture();
    await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "thống kê 3",
        range: "A1",
        startRow: 1,
        createSheetIfMissing: true,
        values: [
          ["Nhóm", "Số lượng"],
          ["A", 10],
        ],
      },
      EXTRA,
    );

    expect(mockBatchUpdateRanges).toHaveBeenCalledWith(
      "ss-1",
      [
        {
          range: "'thống kê 3'!A1",
          values: [
            ["Nhóm", "Số lượng"],
            ["A", 10],
          ],
        },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );
  });

  it("creates tab, writes data, and attaches embedded native charts in a single batch_update_values call", async () => {
    mockEnsureSheetTabAndGridCapacity
      .mockResolvedValueOnce({
        sheetId: 2026,
        title: "thống kê E2E",
        expandedRows: 0,
        expandedCols: 0,
        createdSheet: true,
      })
      .mockResolvedValueOnce({
        sheetId: 2026,
        title: "thống kê E2E",
        expandedRows: 0,
        expandedCols: 0,
        createdSheet: false,
      });
    mockBatchUpdateRanges.mockResolvedValueOnce({
      totalUpdatedRows: 3,
      totalUpdatedColumns: 2,
      totalUpdatedCells: 6,
    });
    mockAddEmbeddedChartsBatch.mockResolvedValueOnce([
      { chartId: 888, title: "Doanh thu theo kênh" },
    ]);

    const { tools } = registerAndCapture();
    const res = await tools.get("batch_update_values")!(
      {
        spreadsheetId: "ss-1",
        sheetName: "thống kê E2E",
        range: "A1",
        startRow: 1,
        createSheetIfMissing: true,
        formatHeaderRow: true,
        values: [
          ["Kênh", "Doanh thu"],
          ["Shopee", 1200000],
          ["Lazada", 800000],
        ],
        charts: [
          {
            title: "Doanh thu theo kênh",
            chartType: "COLUMN",
            domainRange: "A1:A3",
            seriesRanges: ["B1:B3"],
            anchorCell: "D2",
          },
        ],
      },
      EXTRA,
    );

    expect(mockBatchUpdateRanges).toHaveBeenCalledWith(
      "ss-1",
      [
        {
          range: "'thống kê E2E'!A1",
          values: [
            ["Kênh", "Doanh thu"],
            ["Shopee", 1200000],
            ["Lazada", 800000],
          ],
        },
      ],
      "USER_ENTERED",
      { access_token: "at-abc" },
    );
    expect(mockApplyPostWriteRequests).toHaveBeenCalledTimes(1);
    expect(mockAddEmbeddedChartsBatch).toHaveBeenCalledWith(
      "ss-1",
      [
        expect.objectContaining({
          spec: expect.objectContaining({
            title: "Doanh thu theo kênh",
            basicChart: expect.objectContaining({
              chartType: "COLUMN",
              domains: [
                {
                  domain: {
                    sourceRange: {
                      sources: [{ sheetId: 2026, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 1 }],
                    },
                  },
                },
              ],
            }),
          }),
          position: expect.objectContaining({
            overlayPosition: expect.objectContaining({
              anchorCell: { sheetId: 2026, rowIndex: 1, columnIndex: 3 },
            }),
          }),
        }),
      ],
      { access_token: "at-abc" },
    );

    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.createdSheet).toBe(true);
    expect(parsed.chartsCreated).toEqual([{ chartId: 888, title: "Doanh thu theo kênh" }]);
  });
});
