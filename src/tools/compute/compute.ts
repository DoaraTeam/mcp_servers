import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import { runPythonSandboxed } from "@/tools/compute/utils/run-python-sandboxed.js";
import type { ReadOnlyIpcDispatcher } from "@/tools/compute/utils/ptc-ipc-bridge.js";

function extractAllowedProvidersExtra(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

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
        "Chạy code Python (có sẵn pandas, numpy, scipy, matplotlib [Agg], openpyxl, python-dateutil, pypdf + cryptography) trong Docker Sandbox cách ly mạng (--network=none — KHÔNG gọi `pip install` vì container offline). Khi truyền `turnId`, sandbox mount `/tmp/artifacts/{turnId}/` và nếu chạy thành công sẽ TỰ ĐỘNG trả kèm `artifacts` manifest. Hỗ trợ phân tích thống kê/anomaly/xu hướng (`scipy`) và xuất `chart_spec.json`, `analysis_insights.json`, ảnh biểu đồ `.png`/`.svg` hoặc `analysis_report.md` vào `/tmp/artifacts/{turnId}/`. Khi cần kéo nhiều nguồn chỉ đọc ngay trong sandbox, bật `enableIpc=true` (kèm `turnId`). Hãy gộp xử lý, ghi file output và print() tóm tắt vào 1 lần chạy duy nhất.",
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
            "Bật Read-Only IPC Bridge (Anthropic PTC) để script dùng `sandbox_tools` (`drive_list_files`, `drive_download_to_turn`, `gmail_list_emails`, `gmail_download_attachment_to_turn`, `sheets_get_structure`, `sheets_read_range`, `sql_read_query`) gọi tool chỉ đọc ngay trong sandbox (bắt buộc truyền kèm turnId)",
          ),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(60_000)
          .optional()
          .describe("Thời gian tối đa cho phép chạy (ms), mặc định 10000 (hoặc 45000 khi bật enableIpc), tối đa 30000 (60000 khi bật enableIpc)"),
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
        const rawOwnerId = extra?.authInfo?.extra?.["ownerId"];
        const ownerId = typeof rawOwnerId === "string" ? rawOwnerId : undefined;
        const allowedProviders = extractAllowedProvidersExtra(
          extra?.authInfo?.extra?.["allowedProviders"],
        );
        let onIpcCall: ReturnType<ReadOnlyIpcDispatcher["createRunExecutor"]> | undefined;
        if (enableIpc && ipcDispatcher) {
          onIpcCall = ipcDispatcher.createRunExecutor({ ownerId, turnId: trimmedTurnId, allowedProviders });
        }
        let result;
        if (trimmedTurnId) {
          result = await runPythonSandboxed(code, timeoutMs, {
            turnId: trimmedTurnId,
            ...(enableIpc ? { enableIpc: true, onIpcCall } : {}),
          });
        } else {
          result = await runPythonSandboxed(code, timeoutMs);
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      },
    ),
  );
}
