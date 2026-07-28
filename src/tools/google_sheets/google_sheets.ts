import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sheetsFetch, type GoogleSheetsConnectionConfig } from "@/tools/google_sheets/utils/google-sheets-client.js";
import { withErrorHandling } from "@/core/errors.js";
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
      annotations: { readOnlyHint: false, destructiveHint: true },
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
      annotations: { readOnlyHint: false, destructiveHint: true },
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

  // 6. PROMPT: FORMAT SHEET DATA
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
