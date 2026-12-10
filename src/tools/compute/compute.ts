import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import { runPythonSandboxed } from "@/tools/compute/utils/run-python-sandboxed.js";
import type { ReadOnlyIpcDispatcher } from "@/tools/compute/utils/ptc-ipc-bridge.js";

/**
 * Domain "compute" — năng lực TÍNH TOÁN / ETL nội bộ chạy trong Docker container
 * cách ly mạng (--network=none, có pandas/openpyxl/python-dateutil). Không cần
 * credential từ mcp-auth; hỗ trợ tùy chọn Read-Only IPC Bridge cho Anthropic PTC.
 */
export function registerComputeTools(server: McpServer, ipcDispatcher?: ReadOnlyIpcDispatcher) {
  server.registerTool(
    "run_python",
    {
      description:
        "Chạy code Python (có sẵn pandas, openpyxl, python-dateutil) trong Docker Sandbox cách ly mạng (--network=none). Khi truyền `turnId`, sandbox mount `/tmp/artifacts/{turnId}/` và nếu chạy thành công sẽ TỰ ĐỘNG trả kèm `artifacts` manifest (tên file, kích thước, số dòng, cột, sample ngắn). Khi cần vừa đọc/đối chiếu nhiều nguồn chỉ đọc (SQL, Google Sheets, Drive) ngay bên trong script Python để tránh nhiều vòng ReAct, bật `enableIpc=true` (kèm `turnId`) và import `sandbox_tools`. Hãy gộp đọc, làm sạch, ghi file output và print() tóm tắt cuối cùng vào 1 lần chạy duy nhất.",
      inputSchema: {
        code: z
          .string()
          .describe(
            "Code Python cần chạy — PHẢI tự in kết quả ra bằng print() (hoặc ghi file vào /tmp/artifacts/{turnId}/ rồi print tên file)",
          ),
        turnId: z
          .string()
          .optional()
          .describe(
            "ID turn hội thoại (khớp thư mục /tmp/artifacts/{turnId}/) để mount file .csv/.xlsx/.json vào sandbox",
          ),
        enableIpc: z
          .boolean()
          .optional()
          .describe(
            "Bật Read-Only IPC Bridge (Anthropic PTC) để script dùng `from sandbox_tools import sheets_read_range, sheets_get_structure, sql_read_query, drive_download_to_turn` gọi tool chỉ đọc ngay trong sandbox (bắt buộc truyền kèm turnId)",
          ),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(60_000)
          .optional()
          .describe("Thời gian tối đa cho phép chạy (ms), mặc định 10000, tối đa 30000 (hoặc 60000 khi bật enableIpc)"),
      },
      // Container isolation (--network=none --read-only, scoped to /tmp/artifacts/{turnId}) — không đột biến hệ thống ngoài.
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "run_python",
      async (
        {
          code,
          turnId,
          enableIpc,
          timeoutMs,
        }: {
          code: string;
          turnId?: string;
          enableIpc?: boolean;
          timeoutMs?: number;
        },
        extra?: { authInfo?: { extra?: Record<string, unknown> } },
      ) => {
        const trimmedTurnId = turnId?.trim();
        if (enableIpc) {
          if (!trimmedTurnId) {
            throw new ValidationError("Cần truyền turnId khi bật enableIpc.");
          }
          if (!ipcDispatcher) {
            throw new ValidationError("Read-Only IPC Bridge chưa được kích hoạt trên compute server.");
          }
        }
        const ownerId = extra?.authInfo?.extra?.["ownerId"];
        const onIpcCall =
          enableIpc && ipcDispatcher
            ? ipcDispatcher.createRunExecutor({
                ownerId: typeof ownerId === "string" ? ownerId : undefined,
                turnId: trimmedTurnId,
              })
            : undefined;
        const result = trimmedTurnId
          ? await runPythonSandboxed(code, timeoutMs, {
              turnId: trimmedTurnId,
              ...(enableIpc ? { enableIpc: true, onIpcCall } : {}),
            })
          : await runPythonSandboxed(code, timeoutMs);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      },
    ),
  );
}
