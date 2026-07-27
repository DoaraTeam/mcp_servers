import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "@/core/errors.js";
import { runPythonSandboxed } from "@/tools/compute/utils/run-python-sandboxed.js";

/**
 * Domain "compute" — KHÁC hẳn mọi domain khác (sql_server, github...): không
 * có credential/owner nào để lấy qua mcp-auth (không dùng withAuthContext),
 * vì đây không phải hệ thống ngoài cần connect — là năng lực TÍNH TOÁN nội
 * bộ. slack-be phải tự đưa agent này vào danh sách khả dụng KHÔNG ĐIỀU KIỆN
 * (không qua bước "user đã connect chưa" như các agent khác) — xem
 * getAvailableAgents() bên orchestration.
 */
export function registerComputeTools(server: McpServer) {
  server.registerTool(
    "run_python",
    {
      description:
        "Chạy 1 đoạn code Python để TÍNH TOÁN/XỬ LÝ dữ liệu chính xác (VD tính %, trung bình, so sánh ngày giờ, sắp xếp/lọc số liệu đã có sẵn) — dùng khi phép tính có thể sai nếu tự làm bằng suy luận ngôn ngữ. KHÔNG dùng để truy cập file/mạng/hệ thống ngoài (import os/subprocess/socket/shutil/sys, open(), eval(), exec() đều bị chặn) — chỉ nhận input qua biến đã gán sẵn trong code, in kết quả ra bằng print(). Chạy trên máy host thật, CHƯA cách ly mạng/filesystem hoàn toàn — chỉ dùng cho tính toán tin tưởng được.",
      inputSchema: {
        code: z.string().describe("Code Python cần chạy — PHẢI tự in kết quả ra bằng print(), không có cách nào khác để lấy giá trị trả về"),
        timeoutMs: z.number().int().min(1000).max(30_000).optional().describe("Thời gian tối đa cho phép chạy (ms), mặc định 10000, tối đa 30000"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "run_python",
      async ({ code, timeoutMs }: { code: string; timeoutMs?: number }) => {
        const result = await runPythonSandboxed(code, timeoutMs);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      },
    ),
  );
}
