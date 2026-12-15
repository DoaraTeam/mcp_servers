import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import express, { type RequestHandler, type Request } from "express";
import type { ProviderConfig } from "@/core/types.js";
import { randomUUID } from "crypto";
import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "transport" });

function parseAllowedProvidersHeader(
  rawHeader: string | string[] | undefined,
): string[] | undefined {
  if (rawHeader === undefined) return undefined;
  const raw = Array.isArray(rawHeader) ? rawHeader.join(",") : rawHeader;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

// Chặn gọi /mcp trực tiếp từ ngoài (không qua slack-be) — bắt buộc có shared
// secret + owner_id, gắn vào req.auth để tool handler lấy qua extra.authInfo.extra.ownerId.
const verifyInternalCaller: RequestHandler = (req: Request & { auth?: AuthInfo }, res, next) => {
  const apiKey = req.headers["x-internal-api-key"];
  const expected = process.env.MCP_SERVER_INTERNAL_API_KEY;
  if (!expected || apiKey !== expected) {
    log.warn({ ip: req.ip }, "Rejected /mcp call — missing/invalid X-Internal-Api-Key");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const ownerId = req.headers["x-owner-id"];
  const conversationId = req.headers["x-conversation-id"];
  const allowedProviders = parseAllowedProvidersHeader(req.headers["x-allowed-providers"]);
  const extra: Record<string, unknown> = {};
  if (typeof ownerId === "string") {
    extra.ownerId = ownerId;
  }
  if (typeof conversationId === "string" && conversationId.trim()) {
    extra.conversationId = conversationId.trim();
  }
  if (allowedProviders !== undefined) {
    extra.allowedProviders = allowedProviders;
  }

  req.auth = {
    token: String(apiKey),
    clientId: "slack-be",
    scopes: [],
    extra,
  };
  next();
};

/** 1 domain tool (VD "sql_server", "github") — mount tại `/mcp/{key}`. */
export type AgentMap = Record<string, (server: McpServer) => void>;

export type ProviderAuthMode = "oauth2" | "form" | "system" | "delegated";

export interface McpProviderDescriptor {
  id: string;
  label: string;
  description: string;
  authType: ProviderAuthMode;
  endpointPath: string;
}

function buildFallbackCatalog(agentKeys: readonly string[]): McpProviderDescriptor[] {
  return agentKeys.map((id) => ({
    id,
    label: id,
    description: "",
    authType: id === "compute" ? "system" : "oauth2",
    endpointPath: `/mcp/${id}`,
  }));
}

/**
 * MCP SDK: 1 Server chỉ được `connect()` với đúng 1 transport tại 1 thời điểm
 * (`Protocol.connect()` throw nếu gọi 2 lần) — nên KHÔNG thể dùng chung 1
 * transport cho nhiều client. Streamable HTTP là stateful theo session
 * (header `Mcp-Session-Id`), nên mỗi session mới phải có 1 cặp
 * McpServer + StreamableHTTPServerTransport riêng, lưu theo sessionId để
 * request sau của cùng session tái sử dụng đúng transport đó.
 *
 * 1 process mcp_server giờ phục vụ NHIỀU domain tool (sql_server, github...)
 * — mỗi domain mount ở 1 path riêng (`/mcp/sql_server`, `/mcp/github`), session
 * map tách riêng theo domain để không lẫn tool giữa các agent. `/mcp` (không
 * hậu tố) giữ lại làm alias cho domain ĐẦU TIÊN khai trong `agents` — tương
 * thích ngược với endpoint cũ trước khi có nhiều domain.
 */
export function createStreamableHttpApp(
  config: ProviderConfig,
  agents: AgentMap,
  providers?: readonly McpProviderDescriptor[],
): express.Express {
  const agentKeys = Object.keys(agents);
  const catalog = providers && providers.length > 0 ? [...providers] : buildFallbackCatalog(agentKeys);
  const sessionsByAgent = new Map<string, Map<string, StreamableHTTPServerTransport>>();
  for (const key of agentKeys) sessionsByAgent.set(key, new Map());

  async function handleAgentRequest(agentKey: string, req: Request, res: express.Response): Promise<void> {
    const registerTools = agents[agentKey];
    if (!registerTools) {
      res.status(404).json({ error: `Unknown agent "${agentKey}". Available: ${agentKeys.join(", ")}` });
      return;
    }
    const sessions = sessionsByAgent.get(agentKey)!;

    const sessionIdHeader = req.headers["mcp-session-id"];
    const hasSessionHeader = typeof sessionIdHeader === "string";
    const existing = hasSessionHeader ? sessions.get(sessionIdHeader) : undefined;

    if (hasSessionHeader && !existing) {
      log.warn(
        { agentKey, sessionId: sessionIdHeader },
        "Unknown MCP session (server likely restarted) — rejecting so client reconnects",
      );
      const body = req.body as { id?: unknown } | undefined;
      res.status(404).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Session not found" },
        id: body && typeof body === "object" && "id" in body ? body.id : null,
      });
      return;
    }

    let transport: StreamableHTTPServerTransport;
    if (existing) {
      transport = existing;
    } else {
      const ownerId = req.headers["x-owner-id"];
      log.info({ agentKey, ownerId }, "Creating new MCP session");

      const server = new McpServer({ name: `${config.name}:${agentKey}`, version: config.version });
      registerTools(server);

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sessionId) => {
          sessions.set(sessionId, transport);
          log.info({ agentKey, sessionId, activeSessions: sessions.size }, "MCP session initialized");
        },
        onsessionclosed: (sessionId) => {
          sessions.delete(sessionId);
          log.info({ agentKey, sessionId, activeSessions: sessions.size }, "MCP session closed");
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      transport.onerror = (error) => {
        log.error({ err: error, agentKey, sessionId: transport.sessionId }, "MCP transport error");
      };

      await server.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  }

  const app = express();
  app.use(express.json());

  app.use((_req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Mcp-Session-Id, X-Internal-Api-Key, X-Owner-Id, X-Allowed-Providers",
    );
    if (_req.method === "OPTIONS") { res.sendStatus(200); return; }
    next();
  });

  app.get("/providers", verifyInternalCaller, (_req, res) => {
    res.json({ providers: catalog });
  });

  app.all("/mcp/:agent", verifyInternalCaller, async (req, res) => {
    await handleAgentRequest(req.params.agent, req, res);
  });

  // Alias không hậu tố — trỏ về domain ĐẦU TIÊN khai trong `agents`, giữ
  // tương thích ngược cho endpoint cũ (VD AGENT_SQL_SERVER_URL=.../mcp).
  if (agentKeys.length > 0) {
    app.all("/mcp", verifyInternalCaller, async (req, res) => {
      await handleAgentRequest(agentKeys[0], req, res);
    });
  }

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: config.name, version: config.version, agents: agentKeys });
  });

  return app;
}

export function createStreamableHttpServer(
  config: ProviderConfig,
  agents: AgentMap,
  providers?: readonly McpProviderDescriptor[],
): { start: () => Promise<void> } {
  const agentKeys = Object.keys(agents);
  const app = createStreamableHttpApp(config, agents, providers);

  async function start(): Promise<void> {
    return new Promise((resolve) => {
      const port = config.port || 3008;
      app.listen(port, "0.0.0.0", () => {
        log.info({ port, agents: agentKeys }, `[${config.name}] MCP Server running on Streamable HTTP`);
        resolve();
      });
    });
  }

  return { start };
}
