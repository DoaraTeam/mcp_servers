import "dotenv/config";
import * as os from "os";
import { randomUUID } from "crypto";
import { createMcpServer as createHttpMcpServer } from "@/core/http_standard/index.js";
import { createStdioMcpServer } from "@/core/stdio_standard/index.js";
import {
  createStreamableHttpServer,
  type AgentMap,
  type McpProviderDescriptor,
  type ProviderAuthMode,
} from "@/core/streamable_http_standard/index.js";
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
import { registerPlaywrightTools } from "@/tools/playwright/playwright.js";
import { registerWebSearchTools } from "@/tools/web_search/web_search.js";
import { ReadOnlyIpcDispatcher } from "@/tools/compute/utils/ptc-ipc-bridge.js";
import { createLogger } from "@/core/logger.js";
import { startRelayOutboundMode } from "@/tools/relay/start-relay.js";

const log = createLogger({ module: "bootstrap" });

// 1 process phục vụ NHIỀU domain tool — mỗi domain mount ở path riêng
// (VD /mcp/sql_server, /mcp/github). Thêm domain mới chỉ cần thêm 1 dòng ở
// đây, KHÔNG cần tạo repo/service riêng (xem README — bài học từ lần đầu
// làm agent_github thành 1 repo tách biệt, thừa deploy/CI cho 1 domain nhỏ).
interface DomainDefinition {
  register: AgentMap[string];
  label: string;
  description: string;
  authType: ProviderAuthMode;
}

const DOMAIN_DEFINITIONS: Record<string, DomainDefinition> = {
  sql_server: {
    register: registerSqlServerTools,
    label: "SQL Server",
    description: "Truy vấn schema và dữ liệu trên SQL Server.",
    authType: "form",
  },
  github: {
    register: registerGithubTools,
    label: "GitHub",
    description: "Truy cập repository, issue, pull request trên GitHub.",
    authType: "oauth2",
  },
  google_sheets: {
    register: registerGoogleSheetsTools,
    label: "Google Sheets",
    description: "Đọc, phân tích cấu trúc và cập nhật dữ liệu bảng tính Google Sheets.",
    authType: "oauth2",
  },
  google_docs: {
    register: registerGoogleDocsTools,
    label: "Google Docs",
    description:
      "Đọc nội dung Google Docs (kể cả bảng, heading dạng Markdown), tạo mới từ Markdown/HTML có định dạng và chỉnh sửa tài liệu.",
    authType: "oauth2",
  },
  google_mail: {
    register: registerGoogleMailTools,
    label: "Gmail",
    description: "Đọc, soạn và gửi email qua Gmail.",
    authType: "oauth2",
  },
  google_drive: {
    register: registerGoogleDriveTools,
    label: "Google Drive",
    description: "Tìm kiếm, tải về và upload file lên Google Drive.",
    authType: "oauth2",
  },
  google_calendar: {
    register: registerGoogleCalendarTools,
    label: "Google Calendar",
    description: "Đọc và quản lý sự kiện trên Google Calendar.",
    authType: "oauth2",
  },
  slack: {
    register: registerSlackTools,
    label: "Slack",
    description: "Gửi tin nhắn thông báo và tra cứu lịch sử kênh Slack.",
    authType: "oauth2",
  },
  notion: {
    register: registerNotionTools,
    label: "Notion",
    description: "Đọc và chỉnh sửa trang/database trên Notion.",
    authType: "oauth2",
  },
  compute: {
    register: registerComputeTools,
    label: "Python Compute",
    description:
      "Chạy code Python trong Docker Sandbox cách ly mạng (--network=none) để tính toán chính xác, phân tích thống kê, vẽ biểu đồ, và tạo/xuất tài liệu PDF tiếng Việt, Word (.docx), Excel (.xlsx).",
    authType: "system",
  },
  web_search: {
    register: registerWebSearchTools,
    label: "Web Search",
    description:
      "Tìm kiếm thông tin thời gian thực trên Internet (Google/Web Search, tin tức mới nhất, tỷ giá, thời tiết, giá thị trường, tài liệu công khai).",
    authType: "system",
  },
  playwright: {
    register: registerPlaywrightTools,
    label: "Playwright Browser",
    description:
      "Mở trang web không có API, trích xuất bảng HTML hoặc tải file báo cáo vào artifacts cho Python xử lý (chống SSRF).",
    authType: "delegated",
  },
};

const NON_COMPUTE_REGISTRARS: AgentMap = Object.fromEntries(
  Object.entries(DOMAIN_DEFINITIONS)
    .filter(([id]) => id !== "compute")
    .map(([id, def]) => [id, def.register]),
);

const ipcDispatcher = new ReadOnlyIpcDispatcher(NON_COMPUTE_REGISTRARS);

const agents: AgentMap = {
  ...NON_COMPUTE_REGISTRARS,
  compute: (server) => registerComputeTools(server, ipcDispatcher),
};

const PROVIDER_CATALOG: McpProviderDescriptor[] = Object.entries(DOMAIN_DEFINITIONS).map(
  ([id, def]) => ({
    id,
    label: def.label,
    description: def.description,
    authType: def.authType,
    endpointPath: `/mcp/${id}`,
  }),
);

async function bootstrap() {
  const transportMode = process.env.MCP_TRANSPORT ?? "streamable_http";
  log.info({ transportMode, agents: Object.keys(agents) }, "Starting MCP Agent Server...");

  switch (transportMode) {
    case "relay_outbound": {
      await startRelayOutboundMode(agents);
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
        PROVIDER_CATALOG,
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
