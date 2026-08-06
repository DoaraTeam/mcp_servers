import { getAuthContextByProvider } from "@/core/mcp-auth-client.js";
import { AuthenticationError } from "@/core/errors.js";
import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "auth-context" });

interface ToolCallExtra {
  authInfo?: {
    extra?: Record<string, unknown>;
  };
}

/**
 * Bọc tool handler để tự động lấy credential của owner (qua mcp-auth) trước
 * khi thực thi — ownerId đến từ AuthInfo do middleware transport gắn vào,
 * KHÔNG phải từ tool arguments (nên không lộ ra schema mà LLM thấy được).
 *
 * Generic theo `TConfig` — dùng chung được cho mọi domain tool (sql_server
 * truyền `ConnectionConfigInput`, github truyền `GithubConnectionConfig`...),
 * `with-auth-context.ts` không cần biết trước shape config của domain nào.
 */
export function withAuthContext<TArgs, TResult, TConfig = unknown>(
  provider: string,
  handler: (args: TArgs, connectionConfig: TConfig | undefined) => Promise<TResult>
): (args: TArgs, extra: ToolCallExtra) => Promise<TResult> {
  return async (args: TArgs, extra: ToolCallExtra) => {
    if (process.env.MCP_EDGE_MODE === "true") {
      return handler(args, undefined);
    }

    const ownerId = extra?.authInfo?.extra?.["ownerId"] as string | undefined;
    if (!ownerId) {
      log.warn({ provider }, "Tool call missing ownerId in AuthInfo.extra");
      throw new AuthenticationError("Thiếu owner context — request phải đi qua kênh nội bộ đã xác thực");
    }
    const connectionConfig = await getAuthContextByProvider<TConfig>(ownerId, provider);
    return handler(args, connectionConfig);
  };
}
