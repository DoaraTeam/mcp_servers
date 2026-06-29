import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { ProviderConfig, McpServerInstance } from "../types.js";
import { randomUUID } from "crypto";

export function createStreamableHttpServer(config: ProviderConfig): McpServerInstance {
  const server = new McpServer({
    name: config.name,
    version: config.version,
  });

  async function start(): Promise<void> {
    const app = express();
    app.use(express.json());

    app.use((_req, res, next) => {
      res.header("Access-Control-Allow-Origin", "*");
      res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.header("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id");
      if (_req.method === "OPTIONS") { res.sendStatus(200); return; }
      next();
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });

    await server.connect(transport);

    // Streamable HTTP: POST to init + send messages, GET to open SSE stream (needs session)
    app.all("/mcp", async (req, res) => {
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

  return { server, start };
}
