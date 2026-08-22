import "dotenv/config";
import { createMcpServer as createHttpMcpServer } from "@/core/http_standard/index.js";
import { createStdioMcpServer } from "@/core/stdio_standard/index.js";
import { createStreamableHttpServer, type AgentMap } from "@/core/streamable_http_standard/index.js";
import { createRelayOutboundServer } from "@/core/relay_outbound/index.js";
import { registerSqlServerTools } from "@/tools/sql_server/sql_server.js";
import { registerGithubTools } from "@/tools/github/github.js";
import { registerGoogleSheetsTools } from "@/tools/google_sheets/google_sheets.js";
import { registerGoogleDocsTools } from "@/tools/google_docs/google_docs.js";
import { registerGoogleMailTools } from "@/tools/google_mail/google_mail.js";
import { registerGoogleDriveTools } from "@/tools/google_drive/google_drive.js";
import { registerGoogleCalendarTools } from "@/tools/google_calendar/google_calendar.js";
import { registerSlackTools } from "@/tools/slack/slack.js";
import { registerNotionTools } from "@/tools/notion/notion.js";
import { registerComputeTools } from "@/tools/compute/compute.js";
import { createLogger } from "@/core/logger.js";

const log = createLogger({ module: "bootstrap" });

// 1 process phục vụ NHIỀU domain tool — mỗi domain mount ở path riêng
// (VD /mcp/sql_server, /mcp/github). Thêm domain mới chỉ cần thêm 1 dòng ở
// đây, KHÔNG cần tạo repo/service riêng (xem README — bài học từ lần đầu
// làm agent_github thành 1 repo tách biệt, thừa deploy/CI cho 1 domain nhỏ).
const agents: AgentMap = {
  sql_server: registerSqlServerTools,
  github: registerGithubTools,
  google_sheets: registerGoogleSheetsTools,
  google_docs: registerGoogleDocsTools,
  google_mail: registerGoogleMailTools,
  google_drive: registerGoogleDriveTools,
  google_calendar: registerGoogleCalendarTools,
  slack: registerSlackTools,
  notion: registerNotionTools,
  compute: registerComputeTools,
};

async function bootstrap() {
  const transportMode = process.env.MCP_TRANSPORT ?? "streamable_http";
  log.info({ transportMode, agents: Object.keys(agents) }, "Starting MCP Agent Server...");

  switch (transportMode) {
    case "relay_outbound": {
      // LUÔN LUÔN bật HTTP Server ở port 3018 cho tất cả các agent để slack-be gọi trực tiếp
      const port = Number(process.env.MCP_SERVER_PORT_INTERNAL) || 3018;
      const mcp = createStreamableHttpServer({ name: "mcp_agent", version: "1.0.0", port }, agents);
      await mcp.start();

      const url = process.env.EDGE_GATEWAY_URL;
      const workspaceId = process.env.EDGE_WORKSPACE_ID;
      const token = process.env.EDGE_RELAY_TOKEN;
      if (!url || !workspaceId || !token) {
        throw new Error("MCP_TRANSPORT=relay_outbound requires EDGE_GATEWAY_URL, EDGE_WORKSPACE_ID, and EDGE_RELAY_TOKEN");
      }
      const readOnly = process.env.SQL_SERVER_TOOL_MODE !== "full";
      const relay = createRelayOutboundServer(
        { name: "mcp_agent", version: "1.0.0", url, workspaceId, token },
        (server) => registerSqlServerTools(server, { readOnly }),
      );
      await relay.start();
      break;
    }
    case "http": {
      const mcp = createHttpMcpServer({ name: "mcp_agent", version: "1.0.0", port: Number(process.env.PORT) || 3008 });
      registerSqlServerTools(mcp.server);
      await mcp.start();
      break;
    }
    case "stdio": {
      const mcp = createStdioMcpServer({ name: "mcp_agent", version: "1.0.0" });
      registerSqlServerTools(mcp.server);
      await mcp.start();
      break;
    }
    case "streamable_http": {
      // Slack-BE dùng chế độ này — nhiều session đồng thời (nhiều owner khác
      // nhau) cho cả nhiều domain, mount theo path (/mcp/sql_server, /mcp/github)
      // trong cùng 1 process/port.
      const mcp = createStreamableHttpServer(
        { name: "mcp_agent", version: "1.0.0", port: Number(process.env.PORT) || 3008 },
        agents,
      );
      await mcp.start();
      break;
    }
    default:
      throw new Error(`Unknown MCP_TRANSPORT "${transportMode}"`);
  }
}

bootstrap().catch((err) => {
  log.fatal({ err }, "Fatal error during bootstrap");
  process.exit(1);
});
