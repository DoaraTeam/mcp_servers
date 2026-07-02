import "dotenv/config";
import { createMcpServer as createHttpMcpServer } from "./core/http_standard/index.js";
import { createStdioMcpServer } from "./core/stdio_standard/index.js";
import { createStreamableHttpServer } from "./core/streamable_http_standard/index.js";
import { registerSqlServerTools } from "./tools/sql_server/sql_server.js";

async function bootstrap() {
  console.log("🚀 Starting SQL Server MCP Agent...\n");

  // --- BẠN CÓ THỂ ĐỔI TRANSPORT BẰNG CÁCH UNCOMMENT 1 TRONG 3 DÒNG DƯỚI ĐÂY ---

  // 1. Chuẩn HTTP REST (Sài cho Slack-BE, dùng Postman)
  // const mcp = createHttpMcpServer({ name: "sql_server_agent", version: "1.0.0", port: 3008 });

  // 2. Chuẩn Stdio (Sài cho mcp-inspector, Cursor, Windsurf)
  // const mcp = createStdioMcpServer({ name: "sql_server_agent", version: "1.0.0" });

  // 3. Chuẩn Streamable HTTP (Sài cho mcp-inspector via HTTP)
  const mcp = createStreamableHttpServer({
    name: "sql_server_agent",
    version: "1.0.0",
    port: Number(process.env.PORT) || 3008,
  });

  // Đăng ký các Tools
  registerSqlServerTools(mcp);

  // Khởi chạy Server
  await mcp.start();
}

bootstrap().catch((err) => {
  console.error("❌ Fatal error during bootstrap:", err);
  process.exit(1);
});
