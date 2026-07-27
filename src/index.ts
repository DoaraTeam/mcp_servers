import "dotenv/config";
import { createMcpServer as createHttpMcpServer } from "@/core/http_standard/index.js";
import { createStdioMcpServer } from "@/core/stdio_standard/index.js";
import { createStreamableHttpServer, type AgentMap } from "@/core/streamable_http_standard/index.js";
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
  log.info({ agents: Object.keys(agents) }, "Starting MCP Agent Server...");

  // --- BẠN CÓ THỂ ĐỔI TRANSPORT BẰNG CÁCH UNCOMMENT 1 TRONG 3 KHỐI DƯỚI ĐÂY ---

  // 1. Chuẩn HTTP REST (dùng Postman) — single-session, single-domain, đăng
  // ký tool 1 lần. Đổi `registerSqlServerTools` thành `registerGithubTools`
  // nếu muốn test riêng domain kia.
  // const mcp = createHttpMcpServer({ name: "mcp_agent", version: "1.0.0", port: 3008 });
  // registerSqlServerTools(mcp.server);
  // await mcp.start();

  // 2. Chuẩn Stdio (mcp-inspector, Cursor, Windsurf) — single-session, single-domain
  // const mcp = createStdioMcpServer({ name: "mcp_agent", version: "1.0.0" });
  // registerSqlServerTools(mcp.server);
  // await mcp.start();

  // 3. Streamable HTTP (Slack-BE dùng cái này) — nhiều session đồng thời
  // (nhiều owner khác nhau) CHO CẢ NHIỀU DOMAIN, mount theo path
  // (/mcp/sql_server, /mcp/github) trong CÙNG 1 process/port.
  const mcp = createStreamableHttpServer(
    {
      name: "mcp_agent",
      version: "1.0.0",
      port: Number(process.env.PORT) || 3008,
    },
    agents,
  );
  await mcp.start();
}

bootstrap().catch((err) => {
  log.fatal({ err }, "Fatal error during bootstrap");
  process.exit(1);
});
