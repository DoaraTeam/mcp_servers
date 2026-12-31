import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import {
  resolveWebSearchProvider,
  type WebSearchTimeRange,
  type WebSearchTopic,
} from "@/tools/web_search/utils/web-search-providers.js";

const DEFAULT_MAX_RESULTS = 5;
const SEARCH_TIMEOUT_MS = 15_000;

/**
 * Domain "web_search" — tìm kiếm thông tin thời gian thực trên Internet
 * qua Strategy adapter (Serper.dev / Tavily / Brave Search). Dùng API key cấp hệ thống
 * trong env của mcp_server, không yêu cầu người dùng kết nối OAuth.
 */
export function registerWebSearchTools(server: McpServer) {
  server.registerTool(
    "web_search",
    {
      description:
        "Tìm kiếm thông tin thời gian thực trên Internet (Google/Web Search, tin tức mới nhất, tỷ giá, thời tiết, giá thị trường, tài liệu công khai). Trả về danh sách tiêu đề, URL, đoạn trích và câu trả lời tóm tắt (nếu có).",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(400)
          .describe("Từ khóa hoặc câu hỏi cần tìm kiếm trên Internet"),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Số kết quả tối đa (1-10, mặc định 5)"),
        topic: z
          .enum(["general", "news"])
          .optional()
          .describe("Nhóm tìm kiếm: 'general' (web tổng hợp, mặc định) hoặc 'news' (tin tức)"),
        timeRange: z
          .enum(["day", "week", "month", "year"])
          .optional()
          .describe("Lọc kết quả theo độ mới: 'day', 'week', 'month', 'year'"),
        country: z
          .string()
          .min(2)
          .max(2)
          .optional()
          .describe("Mã quốc gia 2 ký tự ISO (mặc định 'vn', VD 'vn', 'us', 'jp')"),
        language: z
          .string()
          .min(2)
          .max(5)
          .optional()
          .describe("Mã ngôn ngữ ưu tiên (mặc định 'vi', VD 'vi', 'en')"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "web_search",
      async (args: {
        query: string;
        maxResults?: number;
        topic?: WebSearchTopic;
        timeRange?: WebSearchTimeRange;
        country?: string;
        language?: string;
      }) => {
        const query = args.query.trim();
        if (!query) {
          throw new ValidationError("Từ khóa tìm kiếm (query) không được để trống.");
        }

        const provider = resolveWebSearchProvider();
        const signal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
        const response = await provider.search(
          {
            query,
            maxResults: args.maxResults ?? DEFAULT_MAX_RESULTS,
            topic: args.topic ?? "general",
            ...(args.timeRange ? { timeRange: args.timeRange } : {}),
            ...(args.country ? { country: args.country } : {}),
            ...(args.language ? { language: args.language } : {}),
          },
          signal,
        );

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(response, null, 2),
            },
          ],
        };
      },
    ),
  );
}
