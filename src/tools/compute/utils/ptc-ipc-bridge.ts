import * as fs from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolveSafeTurnFilePath } from "@/core/turn-artifacts.js";

export interface PtcIpcRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface PtcIpcResponse {
  id: string;
  ok: boolean;
  text?: string;
  spilledToFile?: string;
  error?: string;
}

export type PtcIpcExecutor = (req: PtcIpcRequest) => Promise<PtcIpcResponse>;

type RegisteredToolCallback = (
  args: Record<string, unknown>,
  extra: { authInfo?: { extra?: Record<string, unknown> } },
) => Promise<{ content?: { type: string; text?: string }[]; isError?: boolean }>;

interface ToolMetaEntry {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

const MAX_IPC_CALLS_PER_RUN = 15;
const IPC_CALL_TIMEOUT_MS = 15_000;
const MAX_INLINE_IPC_CHARS = 500_000;

/**
 * Thu thập duy nhất các tool đánh dấu `readOnlyHint: true` (và không destructive)
 * từ các domain registrar hiện có để phục vụ Read-Only IPC Bridge cho Anthropic PTC
 * mà giữ nguyên `--network=none` + rào HITL ngoài sandbox.
 */
export class ReadOnlyIpcDispatcher {
  private readonly readOnlyHandlers = new Map<string, RegisteredToolCallback>();

  constructor(domainRegistrars: Readonly<Record<string, (server: McpServer) => void>>) {
    for (const [domain, register] of Object.entries(domainRegistrars)) {
      if (domain === "compute") continue;
      const collector = {
        registerTool: (name: string, meta: ToolMetaEntry, handler: RegisteredToolCallback) => {
          const isStrictReadOnly =
            meta?.annotations?.readOnlyHint === true &&
            meta?.annotations?.destructiveHint !== true;
          if (isStrictReadOnly) {
            this.readOnlyHandlers.set(`${domain}.${name}`, handler);
          }
        },
        registerPrompt: () => {},
        registerResource: () => {},
      } as unknown as McpServer;
      register(collector);
    }
  }

  listAllowedTools(): string[] {
    return Array.from(this.readOnlyHandlers.keys()).sort();
  }

  createRunExecutor(params: { ownerId?: string; turnId?: string }): PtcIpcExecutor {
    let callCount = 0;

    return async (req: PtcIpcRequest): Promise<PtcIpcResponse> => {
      callCount += 1;
      if (callCount > MAX_IPC_CALLS_PER_RUN) {
        return {
          id: req.id,
          ok: false,
          error: `PTC_IPC_BUDGET_EXCEEDED: vượt giới hạn ${MAX_IPC_CALLS_PER_RUN} lời gọi read-only trong 1 lần run_python.`,
        };
      }

      const handler = this.readOnlyHandlers.get(req.tool);
      if (!handler) {
        return {
          id: req.id,
          ok: false,
          error: `PTC_FORBIDDEN_TOOL: Tool "${req.tool}" không tồn tại hoặc không phải read-only (bị chặn bởi Read-Only IPC Gate).`,
        };
      }

      const extra = {
        authInfo: {
          extra: params.ownerId ? { ownerId: params.ownerId } : {},
        },
      };

      try {
        const res = await Promise.race([
          handler(req.args ?? {}, extra),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC timeout sau ${IPC_CALL_TIMEOUT_MS}ms`)), IPC_CALL_TIMEOUT_MS),
          ),
        ]);

        const text = (res.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text!)
          .join("\n");

        if (res.isError) {
          return { id: req.id, ok: false, error: text || `Tool ${req.tool} trả lỗi.` };
        }

        if (text.length > MAX_INLINE_IPC_CHARS && params.turnId) {
          const filename = `ipc_res_${callCount}.txt`;
          const hostPath = resolveSafeTurnFilePath(params.turnId, filename);
          await fs.promises.writeFile(hostPath, text, "utf8");
          return {
            id: req.id,
            ok: true,
            spilledToFile: `/tmp/artifacts/${params.turnId}/${filename}`,
          };
        }

        return { id: req.id, ok: true, text };
      } catch (err: unknown) {
        return {
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
  }
}
