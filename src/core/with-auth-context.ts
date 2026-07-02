import { getAuthContextByProvider } from "./mcp-auth-client.js";
import { AuthenticationError } from "./errors.js";
import { createLogger } from "./logger.js";
import type { ConnectionConfigInput } from "../tools/sql_server/utils/db.js";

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
 */
export function withAuthContext<TArgs, TResult>(
  provider: string,
  handler: (args: TArgs, connectionConfig: ConnectionConfigInput | undefined) => Promise<TResult>
): (args: TArgs, extra: ToolCallExtra) => Promise<TResult> {
  return async (args: TArgs, extra: ToolCallExtra) => {
    const ownerId = extra?.authInfo?.extra?.["ownerId"] as string | undefined;
    if (!ownerId) {
      log.warn({ provider }, "Tool call missing ownerId in AuthInfo.extra");
      throw new AuthenticationError("Thiếu owner context — request phải đi qua kênh nội bộ đã xác thực");
    }
    const connectionConfig = await getAuthContextByProvider(ownerId, provider);
    return handler(args, connectionConfig);
  };
}
