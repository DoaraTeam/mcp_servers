import { io } from "socket.io-client";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RelayOutboundTransport } from "@/core/relay_outbound/relay-outbound-transport.js";
import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "relay_outbound" });

export interface RelayOutboundConfig {
  name: string;
  version: string;
  url: string;
  workspaceId: string;
  token: string;
}

export function createRelayOutboundServer(
  config: RelayOutboundConfig,
  registerTools: (server: McpServer) => void,
): { start: () => Promise<void> } {
  async function start(): Promise<void> {
    const socket = io(config.url, {
      auth: { workspaceId: config.workspaceId, token: config.token },
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30000,
      randomizationFactor: 0.5,
    });

    socket.on("connect", () => {
      const server = new McpServer({ name: config.name, version: config.version });
      registerTools(server);
      void server.connect(new RelayOutboundTransport(socket)).then(() => {
        log.info({ workspaceId: config.workspaceId, socketId: socket.id }, "Edge relay connected");
      });
    });

    socket.on("disconnect", (reason) => {
      log.warn({ workspaceId: config.workspaceId, reason }, "Edge relay disconnected");
    });

    socket.on("connect_error", (error: Error) => {
      log.error({ workspaceId: config.workspaceId, err: error }, "Edge relay connect error");
    });
  }

  return { start };
}
