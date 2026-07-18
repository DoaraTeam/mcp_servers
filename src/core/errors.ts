import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "tool" });

// Mã HTTP kinh điển cho tình trạng TẠM THỜI (rate limit/gateway-quá tải) — nơi
// thử lại sau vài trăm ms có cơ hội thành công thật. Dùng chung cho MỌI nơi
// quyết định `retryable` trong file này, để khớp đúng 1 nguồn duy nhất với
// slack-be/apps/orchestration/src/executor/tool-error-classifier.util.ts (bên
// tiêu thụ envelope này) — 2 bên PHẢI đồng bộ tập mã này.
export const RETRYABLE_HTTP_STATUS_CODES = new Set([429, 502, 503, 504]);

/**
 * Base MCP Error class — `retryable` quyết định NGAY TẠI NƠI LỖI PHÁT SINH
 * (nơi duy nhất biết chắc bản chất lỗi), không phải đoán lại từ xa ở
 * slack-be. Mặc định `false` (AN TOÀN — đa số lỗi ứng dụng là cố định);
 * chỉ set `true` ở đúng những chỗ biết chắc là tạm thời (VD upstream trả
 * 429/502/503/504).
 */
export class McpError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: unknown,
    public readonly retryable: boolean = false
  ) {
    super(message);
    this.name = "McpError";
  }

  toResponse() {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: true,
            retryable: this.retryable,
            code: this.code,
            message: this.message,
          }),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool execution error - when a tool fails during execution
 */
export class ToolExecutionError extends McpError {
  constructor(toolName: string, message: string, details?: unknown, retryable = false) {
    super(message, `TOOL_EXECUTION_ERROR:${toolName}`, details, retryable);
    this.name = "ToolExecutionError";
  }
}

/**
 * Validation error - when input validation fails. Luôn cố định — dữ liệu
 * input sai thì thử lại y hệt input đó vẫn sai y hệt, không có tham số
 * `retryable` (không có ý nghĩa gì để override).
 */
export class ValidationError extends McpError {
  constructor(message: string, details?: unknown) {
    super(message, "VALIDATION_ERROR", details, false);
    this.name = "ValidationError";
  }
}

/**
 * Authentication error - when auth fails. ĐA SỐ là cố định (chưa kết nối,
 * token bị thu hồi — user phải tự kết nối lại), nhưng 1 trường hợp KHÔNG cố
 * định: chính mcp-auth (service riêng) tạm thời quá tải/gateway lỗi khi ta
 * gọi nó — nơi gọi (mcp-auth-client.ts) tự quyết `retryable` theo status
 * code THẬT nhận được từ mcp-auth lúc đó.
 */
export class AuthenticationError extends McpError {
  constructor(message: string = "Authentication failed", details?: unknown, retryable = false) {
    super(message, "AUTHENTICATION_ERROR", details, retryable);
    this.name = "AuthenticationError";
  }
}

/**
 * Not found error — luôn cố định, tài nguyên không tồn tại thì thử lại vẫn
 * không tồn tại.
 */
export class NotFoundError extends McpError {
  constructor(resource: string, details?: unknown) {
    super(`${resource} not found`, "NOT_FOUND", details, false);
    this.name = "NotFoundError";
  }
}

/**
 * Wrap an async function with error handling
 */
export function withErrorHandling<TArgs, TExtra, TResult>(
  toolName: string,
  handler: (args: TArgs, extra: TExtra) => Promise<TResult>
): (args: TArgs, extra: TExtra) => Promise<TResult | { content: Array<{ type: "text"; text: string }>; isError: boolean }> {
  return async (args: TArgs, extra: TExtra) => {
    const startedAt = Date.now();
    log.debug({ toolName }, `Tool "${toolName}" started`);
    try {
      const result = await handler(args, extra);
      log.info({ toolName, durationMs: Date.now() - startedAt }, `Tool "${toolName}" completed`);
      return result;
    } catch (error) {
      // Lỗi trong tool KHÔNG throw lên tới slack-be (được convert thành content
      // trả về cho LLM) — nếu không log ở đây, lỗi thật biến mất hoàn toàn,
      // chỉ còn lại câu Gemini tự diễn giải lại.
      log.error({ toolName, err: error }, `Tool "${toolName}" failed`);

      if (error instanceof McpError) {
        return error.toResponse();
      }

      // Lỗi KHÔNG được phân loại (không phải McpError) — không có cách nào
      // biết chắc bản chất, mặc định `retryable: false` (AN TOÀN).
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              error: true,
              retryable: false,
              code: `UNKNOWN_ERROR:${toolName}`,
              message: `Error in ${toolName}: ${message}`,
            }),
          },
        ],
        isError: true,
      };
    }
  };
}
