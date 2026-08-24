import * as os from "os";
import { randomUUID } from "crypto";
import { createStreamableHttpServer, type AgentMap } from "@/core/streamable_http_standard/index.js";
import { createRelayOutboundServer } from "@/core/relay_outbound/index.js";
import { registerSqlServerTools } from "@/tools/sql_server/sql_server.js";

export async function startRelayOutboundMode(agents: AgentMap) {
  const port = Number(process.env.MCP_SERVER_PORT_INTERNAL) || 3018;
  const mcp = createStreamableHttpServer({ name: "mcp_agent", version: "1.0.0", port }, agents);
  await mcp.start();

  const url = process.env.EDGE_GATEWAY_URL;
  const wsUrl = process.env.EDGE_WS_URL;
  const workspaceId = process.env.EDGE_WORKSPACE_ID;
  const clientSecret = process.env.EDGE_CLIENT_SECRET;
  const deviceId = `${os.hostname()}-${randomUUID().slice(0, 8)}`;
  if (!url || !workspaceId || !clientSecret) {
    throw new Error("MCP_TRANSPORT=relay_outbound requires EDGE_GATEWAY_URL, EDGE_WORKSPACE_ID, and EDGE_CLIENT_SECRET");
  }

  const readOnly = process.env.SQL_SERVER_TOOL_MODE !== "full";
  const relay = createRelayOutboundServer(
    { name: "mcp_agent", version: "1.0.0", url, wsUrl: wsUrl as string, workspaceId, clientSecret, deviceId },
    (server) => registerSqlServerTools(server, { readOnly }),
  );
  await relay.start();
}
