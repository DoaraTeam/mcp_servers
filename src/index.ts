import "dotenv/config";
import { createMcpServer as createHttpMcpServer } from "./core/http_standard/index.js";
import { createStdioMcpServer } from "./core/stdio_standard/index.js";
import { createStreamableHttpServer } from "./core/streamable_http_standard/index.js";
import { registerSqlServerTools } from "./tools/sql_server/sql_server.js";
import { createLogger } from "./core/logger.js";

const log = createLogger({ module: "bootstrap" });

async function bootstrap() {
  log.info("Starting SQL Server MCP Agent...");

  // --- BẠN CÓ THỂ ĐỔI TRANSPORT BẰNG CÁCH UNCOMMENT 1 TRONG 3 KHỐI DƯỚI ĐÂY ---

  // 1. Chuẩn HTTP REST (dùng Postman) — single-session, đăng ký tool 1 lần
  // const mcp = createHttpMcpServer({ name: "sql_server_agent", version: "1.0.0", port: 3008 });
  // registerSqlServerTools(mcp.server);
  // await mcp.start();

  // 2. Chuẩn Stdio (mcp-inspector, Cursor, Windsurf) — single-session, đăng ký tool 1 lần
  // const mcp = createStdioMcpServer({ name: "sql_server_agent", version: "1.0.0" });
  // registerSqlServerTools(mcp.server);
  // await mcp.start();

  // 3. Streamable HTTP (Slack-BE dùng cái này) — nhiều session đồng thời
  // (nhiều owner khác nhau), mỗi session cần 1 McpServer riêng nên
  // registerSqlServerTools được truyền vào làm callback, gọi lại mỗi session mới.
  const mcp = createStreamableHttpServer(
    {
      name: "sql_server_agent",
      version: "1.0.0",
      port: Number(process.env.PORT) || 3008,
    },
    registerSqlServerTools,
  );
  await mcp.start();
}

bootstrap().catch((err) => {
  log.fatal({ err }, "Fatal error during bootstrap");
  process.exit(1);
});
