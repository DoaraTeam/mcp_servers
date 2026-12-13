import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createStreamableHttpApp,
  type McpProviderDescriptor,
} from "@/core/streamable_http_standard/index.js";

async function parseMcpRpcResponse(res: Response): Promise<Record<string, unknown> | null> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
    return dataLine ? (JSON.parse(dataLine.slice(6)) as Record<string, unknown>) : null;
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : null;
}

describe("GET /providers catalog endpoint", () => {
  const prevApiKey = process.env.MCP_SERVER_INTERNAL_API_KEY;
  let server: Server | undefined;
  let baseUrl = "";

  const sampleProviders: McpProviderDescriptor[] = [
    {
      id: "google_sheets",
      label: "Google Sheets",
      description: "Đọc và cập nhật Google Sheets.",
      authType: "oauth2",
      endpointPath: "/mcp/google_sheets",
    },
    {
      id: "compute",
      label: "Python Compute",
      description: "Docker sandbox compute.",
      authType: "system",
      endpointPath: "/mcp/compute",
    },
  ];

  beforeEach(async () => {
    process.env.MCP_SERVER_INTERNAL_API_KEY = "test-internal-key";
    const app = createStreamableHttpApp(
      { name: "mcp_agent", version: "1.0.0", port: 0 },
      {
        google_sheets: () => {},
        compute: (mcpServer: McpServer) => {
          mcpServer.registerTool(
            "echo_scope",
            { description: "Echo auth extra", inputSchema: {} },
            async (_args: unknown, extra: { authInfo?: { extra?: Record<string, unknown> } }) => ({
              content: [{ type: "text", text: JSON.stringify(extra?.authInfo?.extra ?? {}) }],
            }),
          );
        },
      },
      sampleProviders,
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server!.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (prevApiKey === undefined) delete process.env.MCP_SERVER_INTERNAL_API_KEY;
    else process.env.MCP_SERVER_INTERNAL_API_KEY = prevApiKey;
  });

  it("rejects unauthorized callers without X-Internal-Api-Key", async () => {
    const res = await fetch(`${baseUrl}/providers`);
    expect(res.status).toBe(401);
  });

  it("returns provider descriptors with label, description, authType, and endpointPath", async () => {
    const res = await fetch(`${baseUrl}/providers`, {
      headers: { "X-Internal-Api-Key": "test-internal-key" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: McpProviderDescriptor[] };
    expect(body.providers).toEqual(sampleProviders);
  });

  it("propagates per-request X-Allowed-Providers across consecutive requests on the same Mcp-Session-Id", async () => {
    const baseHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Internal-Api-Key": "test-internal-key",
      "X-Owner-Id": "owner-http-1",
    };

    const initRes = await fetch(`${baseUrl}/mcp/compute`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    await fetch(`${baseUrl}/mcp/compute`, {
      method: "POST",
      headers: { ...baseHeaders, "Mcp-Session-Id": sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    const call1 = await fetch(`${baseUrl}/mcp/compute`, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Mcp-Session-Id": sessionId!,
        "X-Allowed-Providers": "google_drive,sql_server",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo_scope", arguments: {} },
      }),
    });
    const body1 = (await parseMcpRpcResponse(call1)) as {
      result?: { content?: Array<{ text: string }> };
    };
    expect(JSON.parse(body1?.result?.content?.[0]?.text ?? "{}")).toEqual({
      ownerId: "owner-http-1",
      allowedProviders: ["google_drive", "sql_server"],
    });

    const call2 = await fetch(`${baseUrl}/mcp/compute`, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Mcp-Session-Id": sessionId!,
        "X-Allowed-Providers": "google_sheets",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo_scope", arguments: {} },
      }),
    });
    const body2 = (await parseMcpRpcResponse(call2)) as {
      result?: { content?: Array<{ text: string }> };
    };
    expect(JSON.parse(body2?.result?.content?.[0]?.text ?? "{}")).toEqual({
      ownerId: "owner-http-1",
      allowedProviders: ["google_sheets"],
    });
  });
});
