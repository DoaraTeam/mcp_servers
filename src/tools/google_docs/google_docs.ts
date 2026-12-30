import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createGoogleDocFromHtml,
  docsFetch,
  type GoogleDocsConnectionConfig,
} from "@/tools/google_docs/utils/google-docs-client.js";
import {
  extractDocumentAsMarkdown,
  markdownToDocsBatchRequests,
  markdownToGoogleHtml,
  resolveDocumentEndIndex,
  type GoogleDocPayload,
} from "@/tools/google_docs/utils/google-docs-markdown.util.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_docs";

interface BatchUpdateResult {
  replies?: { replaceAllText?: { occurrencesChanged?: number } }[];
}

function isForbiddenError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "status" in err) {
    return (err as { status?: number }).status === 403;
  }
  return err instanceof Error && err.message.includes(" 403 ");
}

async function createDocViaDocsApiFallback(
  title: string,
  markdownContent: string | undefined,
  config: GoogleDocsConnectionConfig | undefined,
): Promise<string> {
  const doc = await docsFetch<GoogleDocPayload>("", config, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
  if (!doc.documentId) {
    throw new Error("Google Docs API không trả về documentId sau khi tạo document");
  }
  if (markdownContent?.trim()) {
    const requests = markdownToDocsBatchRequests(markdownContent, 1);
    if (requests.length > 0) {
      await docsFetch(`/${doc.documentId}:batchUpdate`, config, {
        method: "POST",
        body: JSON.stringify({ requests }),
      });
    }
  }
  return `https://docs.google.com/document/d/${doc.documentId}/edit`;
}

export function registerGoogleDocsTools(server: McpServer) {
  // 1. TOOL: GET DOCUMENT CONTENT (đọc đủ Heading, chữ đậm/nghiêng, bullet và bảng dạng Markdown)
  server.registerTool(
    "get_document_content",
    {
      description:
        "Đọc toàn bộ nội dung THẬT của 1 Google Doc dưới dạng Markdown (giữ nguyên Heading, danh sách, định dạng chữ và đầy đủ các bảng). Dùng khi user hỏi nội dung tài liệu, hoặc cần đọc trước khi thêm/thay thế text.",
      inputSchema: {
        documentId: z
          .string()
          .describe(
            "ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_document_content",
      withAuthContext(
        PROVIDER,
        async (
          { documentId }: { documentId: string },
          config: GoogleDocsConnectionConfig | undefined,
        ) => {
          const doc = await docsFetch<GoogleDocPayload>(`/${documentId}`, config);
          const markdown = extractDocumentAsMarkdown(doc);
          return {
            content: [
              {
                type: "text" as const,
                text: `# ${doc.title ?? documentId}\n\n${markdown}`,
              },
            ],
          };
        },
      ),
    ),
  );

  // 2. TOOL: APPEND DOCUMENT TEXT (mặc định hỗ trợ Markdown: Heading, bold, italic, list)
  server.registerTool(
    "append_document_text",
    {
      description:
        "Thêm nội dung vào CUỐI 1 Google Doc, không xoá nội dung cũ. Mặc định hiểu Markdown (`format='markdown'`) để định dạng Heading, in đậm, in nghiêng, danh sách; truyền `format='plain'` nếu muốn chèn text thuần. Đây là hành động THAY ĐỔI tài liệu thật.",
      inputSchema: {
        documentId: z
          .string()
          .describe(
            "ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit",
          ),
        text: z.string().describe("Nội dung Markdown hoặc text cần thêm vào cuối tài liệu"),
        format: z
          .enum(["markdown", "plain"])
          .optional()
          .describe("Định dạng đầu vào: 'markdown' (mặc định) hoặc 'plain'"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "append_document_text",
      withAuthContext(
        PROVIDER,
        async (
          {
            documentId,
            text,
            format,
          }: { documentId: string; text: string; format?: "markdown" | "plain" },
          config: GoogleDocsConnectionConfig | undefined,
        ) => {
          if (format === "plain") {
            await docsFetch(`/${documentId}:batchUpdate`, config, {
              method: "POST",
              body: JSON.stringify({
                requests: [{ insertText: { endOfSegmentLocation: {}, text } }],
              }),
            });
            return {
              content: [{ type: "text" as const, text: "Đã thêm nội dung vào cuối document" }],
            };
          }

          const doc = await docsFetch<GoogleDocPayload>(`/${documentId}`, config);
          const endIndex = resolveDocumentEndIndex(doc);
          const prefix = endIndex > 1 ? "\n" : "";
          const requests = markdownToDocsBatchRequests(`${prefix}${text}`, endIndex);
          if (requests.length > 0) {
            await docsFetch(`/${documentId}:batchUpdate`, config, {
              method: "POST",
              body: JSON.stringify({ requests }),
            });
          }
          return {
            content: [
              {
                type: "text" as const,
                text: "Đã thêm nội dung có định dạng vào cuối document",
              },
            ],
          };
        },
      ),
    ),
  );

  // 3. TOOL: CREATE DOCUMENT (tạo Google Doc mới từ Markdown/HTML giữ nguyên Heading, bảng, list)
  server.registerTool(
    "create_document",
    {
      description:
        "Tạo 1 Google Doc MỚI HOÀN TOÀN với tiêu đề và nội dung Markdown (hỗ trợ đầy đủ Heading, bảng Markdown, danh sách, in đậm/nghiêng, đường dẫn), trả về link document vừa tạo. Dùng khi user muốn TẠO document mới.",
      inputSchema: {
        title: z.string().describe("Tiêu đề của document mới"),
        markdown: z
          .string()
          .optional()
          .describe("Nội dung Markdown của tài liệu (hỗ trợ Heading, bảng, danh sách, in đậm/nghiêng)"),
        text: z
          .string()
          .optional()
          .describe("Alias tương thích cho nội dung ban đầu (ưu tiên `markdown` nếu truyền cả hai)"),
        folderId: z
          .string()
          .optional()
          .describe("ID thư mục Google Drive đích (tuỳ chọn, để trống lưu ở My Drive)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "create_document",
      withAuthContext(
        PROVIDER,
        async (
          {
            title,
            markdown,
            text,
            folderId,
          }: { title: string; markdown?: string; text?: string; folderId?: string },
          config: GoogleDocsConnectionConfig | undefined,
        ) => {
          const bodyContent = markdown ?? text;
          if (bodyContent?.trim()) {
            const html = markdownToGoogleHtml(bodyContent, title);
            try {
              const created = await createGoogleDocFromHtml({
                title,
                html,
                folderId,
                config,
              });
              const link =
                created.webViewLink ??
                `https://docs.google.com/document/d/${created.id}/edit`;
              return {
                content: [
                  { type: "text" as const, text: `Đã tạo document "${title}": ${link}` },
                ],
              };
            } catch (err) {
              if (!isForbiddenError(err)) {
                throw err;
              }
            }
          }

          const fallbackLink = await createDocViaDocsApiFallback(
            title,
            bodyContent,
            config,
          );
          return {
            content: [
              { type: "text" as const, text: `Đã tạo document "${title}": ${fallbackLink}` },
            ],
          };
        },
      ),
    ),
  );

  // 4. TOOL: REPLACE DOCUMENT TEXT (hành động — tìm & thay thế TẤT CẢ chỗ khớp, ghi đè nội dung thật)
  server.registerTool(
    "replace_document_text",
    {
      description:
        "Tìm và thay thế TẤT CẢ đoạn text khớp trong 1 Google Doc. Đây là hành động GHI ĐÈ nội dung thật — chỉ dùng khi user rõ ràng muốn sửa/thay thế text, không tự ý gọi khi chỉ đang hỏi thông tin.",
      inputSchema: {
        documentId: z
          .string()
          .describe(
            "ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit",
          ),
        searchText: z.string().describe("Đoạn text cần tìm"),
        replaceText: z.string().describe("Đoạn text dùng để thay thế"),
        matchCase: z.boolean().optional().describe("Phân biệt hoa/thường, mặc định false"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "replace_document_text",
      withAuthContext(
        PROVIDER,
        async (
          {
            documentId,
            searchText,
            replaceText,
            matchCase,
          }: {
            documentId: string;
            searchText: string;
            replaceText: string;
            matchCase?: boolean;
          },
          config: GoogleDocsConnectionConfig | undefined,
        ) => {
          const result = await docsFetch<BatchUpdateResult>(`/${documentId}:batchUpdate`, config, {
            method: "POST",
            body: JSON.stringify({
              requests: [
                {
                  replaceAllText: {
                    containsText: { text: searchText, matchCase: matchCase ?? false },
                    replaceText,
                  },
                },
              ],
            }),
          });
          const changed = result.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
          return {
            content: [
              { type: "text" as const, text: `Đã thay thế ${changed} chỗ khớp với "${searchText}"` },
            ],
          };
        },
      ),
    ),
  );

  // 5. PROMPT: DRAFT DOCUMENT
  server.registerPrompt(
    "draft_document",
    {
      description: "Draft a professional document based on notes",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Please draft a professional Markdown document based on my raw notes, ensuring correct spelling, clear headings, and tables where helpful. Then use create_document (with `markdown`) to save it as a new Google Doc (or append_document_text if I already gave you an existing document).",
          },
        },
      ],
    }),
  );
}
