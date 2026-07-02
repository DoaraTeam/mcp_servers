import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import express, { type RequestHandler, type Request } from "express";
import type { ProviderConfig } from "../types.js";
import { randomUUID } from "crypto";

// Chặn gọi /mcp trực tiếp từ ngoài (không qua slack-be) — bắt buộc có shared
// secret + owner_id, gắn vào req.auth để tool handler lấy qua extra.authInfo.extra.ownerId.
const verifyInternalCaller: RequestHandler = (req: Request & { auth?: AuthInfo }, res, next) => {
  const apiKey = req.headers["x-internal-api-key"];
  const expected = process.env.MCP_SERVER_INTERNAL_API_KEY;
  if (!expected || apiKey !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const ownerId = req.headers["x-owner-id"];
  req.auth = {
    token: String(apiKey),
    clientId: "slack-be",
    scopes: [],
    extra: typeof ownerId === "string" ? { ownerId } : {},
  };
  next();
};

/**
 * MCP SDK: 1 Server chỉ được `connect()` với đúng 1 transport tại 1 thời điểm
 * (`Protocol.connect()` throw nếu gọi 2 lần) — nên KHÔNG thể dùng chung 1
 * transport cho nhiều client. Streamable HTTP là stateful theo session
 * (header `Mcp-Session-Id`), nên mỗi session mới phải có 1 cặp
 * McpServer + StreamableHTTPServerTransport riêng, lưu theo sessionId để
 * request sau của cùng session tái sử dụng đúng transport đó.
 */
export function createStreamableHttpServer(
  config: ProviderConfig,
  registerTools: (server: McpServer) => void,
): { start: () => Promise<void> } {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  async function start(): Promise<void> {
    const app = express();
    app.use(express.json());

    app.use((_req, res, next) => {
      res.header("Access-Control-Allow-Origin", "*");
      res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.header("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, X-Internal-Api-Key, X-Owner-Id");
      if (_req.method === "OPTIONS") { res.sendStatus(200); return; }
      next();
    });

    app.all("/mcp", verifyInternalCaller, async (req, res) => {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const existing = typeof sessionIdHeader === "string" ? sessions.get(sessionIdHeader) : undefined;

      let transport: StreamableHTTPServerTransport;
      if (existing) {
        transport = existing;
      } else {
        const server = new McpServer({ name: config.name, version: config.version });
        registerTools(server);

        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            sessions.set(sessionId, transport);
          },
          onsessionclosed: (sessionId) => {
            sessions.delete(sessionId);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };

        await server.connect(transport);
      }

      await transport.handleRequest(req, res, req.body);
    });

    app.get("/health", (_req, res) => {
      res.json({ status: "ok", server: config.name, version: config.version });
    });

    return new Promise((resolve) => {
      const port = config.port || 3008;
      app.listen(port, "0.0.0.0", () => {
        console.log(`[${config.name}] MCP Server running on Streamable HTTP (Port ${port})`);
        resolve();
      });
    });
  }

  return { start };
}
