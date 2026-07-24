import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockSheetsFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_sheets/utils/google-sheets-client.js", () => ({
  sheetsFetch: mockSheetsFetch,
}));

import { registerGoogleSheetsTools } from "@/tools/google_sheets/google_sheets.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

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

  it("marks write/append/create tools with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    for (const name of ["write_sheet_values", "append_sheet_values", "create_spreadsheet"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });
});
