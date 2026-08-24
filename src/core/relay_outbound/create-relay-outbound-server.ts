import { io } from "socket.io-client";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RelayOutboundTransport } from "@/core/relay_outbound/relay-outbound-transport.js";
import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "relay_outbound" });

export interface RelayOutboundConfig {
  name: string;
  version: string;
  url: string;
  wsUrl: string;
  workspaceId: string;
  clientSecret: string;
  deviceId: string;
}

export function createRelayOutboundServer(
  config: RelayOutboundConfig,
  registerTools: (server: McpServer) => void,
): { start: () => Promise<void> } {
  let currentTransport: RelayOutboundTransport | undefined;
  let jwtToken = "";

  async function fetchJwt(): Promise<string> {
    const authUrl = `${config.url}/edge-relay/auth/token`;
    const res = await fetch(authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: config.workspaceId, clientSecret: config.clientSecret }),
    });
    if (!res.ok) {
      throw new Error(`Login failed: ${res.status}`);
    }
    const data = await res.json();
    return data.accessToken;
  }

  async function start(): Promise<void> {
    jwtToken = await fetchJwt();

    setInterval(async () => {
      try {
        jwtToken = await fetchJwt();
        log.info("JWT refreshed");
      } catch (error) {
        log.error({ err: error }, "JWT refresh failed");
      }
    }, 50 * 60 * 1000);

    const socketUrl = config.wsUrl;
    const socket = io(socketUrl, {
      auth: (cb) => cb({ workspaceId: config.workspaceId, token: jwtToken, deviceId: config.deviceId }),
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30000,
      randomizationFactor: 0.5,
    });

    socket.on("connect", () => {
      void (async () => {
        await currentTransport?.close();
        const server = new McpServer({ name: config.name, version: config.version });
        registerTools(server);
        const transport = new RelayOutboundTransport(socket);
        currentTransport = transport;
        await server.connect(transport);
        log.info({ workspaceId: config.workspaceId, socketId: socket.id }, "Edge relay connected");
      })();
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
