import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { docsFetch, type GoogleDocsConnectionConfig } from "@/tools/google_docs/utils/google-docs-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_docs";

interface DocContent {
  paragraph?: {
    elements?: { textRun?: { content?: string } }[];
  };
}

interface GoogleDoc {
  documentId?: string;
  title?: string;
  body?: { content?: DocContent[] };
}

interface BatchUpdateResult {
  replies?: { replaceAllText?: { occurrencesChanged?: number } }[];
}

function extractPlainText(doc: GoogleDoc): string {
  return (doc.body?.content ?? [])
    .flatMap((el) => el.paragraph?.elements ?? [])
    .map((el) => el.textRun?.content ?? "")
    .join("");
}

export function registerGoogleDocsTools(server: McpServer) {
  // 1. TOOL: GET DOCUMENT CONTENT (khám phá + đọc — Doc chỉ có 1 nội dung, không có khái niệm "list tab" như Sheets)
  server.registerTool(
    "get_document_content",
    {
      description:
        "Đọc toàn bộ nội dung text THẬT của 1 Google Doc. Dùng khi user hỏi nội dung tài liệu, hoặc cần đọc trước khi thêm/thay thế text (append_document_text/replace_document_text).",
      inputSchema: {
        documentId: z.string().describe("ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_document_content",
      withAuthContext(PROVIDER, async ({ documentId }: { documentId: string }, config: GoogleDocsConnectionConfig | undefined) => {
        const doc = await docsFetch<GoogleDoc>(`/${documentId}`, config);
        const text = extractPlainText(doc);
        return { content: [{ type: "text" as const, text: `# ${doc.title ?? documentId}\n\n${text}` }] };
      }),
    ),
  );

  // 2. TOOL: APPEND DOCUMENT TEXT (hành động — thêm text vào cuối, KHÔNG xoá nội dung cũ)
  server.registerTool(
    "append_document_text",
    {
      description:
        "Thêm text vào CUỐI 1 Google Doc, không xoá nội dung cũ. Đây là hành động THAY ĐỔI tài liệu thật — chỉ dùng khi user rõ ràng muốn thêm nội dung, không tự ý gọi khi chỉ đang hỏi thông tin.",
      inputSchema: {
        documentId: z.string().describe("ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
        text: z.string().describe("Nội dung text cần thêm vào cuối tài liệu"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "append_document_text",
      withAuthContext(PROVIDER, async ({ documentId, text }: { documentId: string; text: string }, config: GoogleDocsConnectionConfig | undefined) => {
        await docsFetch(`/${documentId}:batchUpdate`, config, {
          method: "POST",
          body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text } }] }),
        });
        return { content: [{ type: "text" as const, text: "Đã thêm nội dung vào cuối document" }] };
      }),
    ),
  );

  // 3. TOOL: CREATE DOCUMENT (hành động — tạo document MỚI HOÀN TOÀN, không
  // phải sửa document có sẵn — trước đây KHÔNG tồn tại tool này, khiến model
  // phải tự bịa documentId để gọi append_document_text, luôn 404.)
  server.registerTool(
    "create_document",
    {
      description:
        "Tạo 1 Google Doc MỚI HOÀN TOÀN với tiêu đề (và tuỳ chọn nội dung ban đầu), trả về link document vừa tạo. Dùng khi user muốn TẠO document mới. KHÔNG dùng append_document_text/replace_document_text cho việc này — 2 tool đó chỉ sửa được document ĐÃ TỒN TẠI (cần documentId thật), không tạo mới được.",
      inputSchema: {
        title: z.string().describe("Tiêu đề của document mới"),
        text: z.string().optional().describe("Nội dung text ban đầu của document (tuỳ chọn)"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "create_document",
      withAuthContext(PROVIDER, async ({ title, text }: { title: string; text?: string }, config: GoogleDocsConnectionConfig | undefined) => {
        const doc = await docsFetch<GoogleDoc>("", config, {
          method: "POST",
          body: JSON.stringify({ title }),
        });
        if (!doc.documentId) {
          throw new Error("Google Docs API không trả về documentId sau khi tạo document");
        }

        if (text) {
          await docsFetch(`/${doc.documentId}:batchUpdate`, config, {
            method: "POST",
            body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text } }] }),
          });
        }

        const link = `https://docs.google.com/document/d/${doc.documentId}/edit`;
        return { content: [{ type: "text" as const, text: `Đã tạo document "${title}": ${link}` }] };
      }),
    ),
  );

  // 4. TOOL: REPLACE DOCUMENT TEXT (hành động — tìm & thay thế TẤT CẢ chỗ khớp, ghi đè nội dung thật)
  server.registerTool(
    "replace_document_text",
    {
      description:
        "Tìm và thay thế TẤT CẢ đoạn text khớp trong 1 Google Doc. Đây là hành động GHI ĐÈ nội dung thật — chỉ dùng khi user rõ ràng muốn sửa/thay thế text, không tự ý gọi khi chỉ đang hỏi thông tin.",
      inputSchema: {
        documentId: z.string().describe("ID của document — nếu user đưa nguyên URL (VD https://docs.google.com/document/d/XXX/edit), CHỈ lấy đúng đoạn XXX giữa /d/ và /edit, KHÔNG lấy kèm phần ?gid=/#gid= hay bất kỳ phần nào khác của URL"),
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
          { documentId, searchText, replaceText, matchCase }: { documentId: string; searchText: string; replaceText: string; matchCase?: boolean },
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
          return { content: [{ type: "text" as const, text: `Đã thay thế ${changed} chỗ khớp với "${searchText}"` }] };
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
    () => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: "Please draft a professional document based on my raw notes, ensuring correct spelling and grammar. Then use create_document to save it as a new document (or append_document_text if I already gave you an existing document to add to)."
          }
        }]
      };
    }
  );
}
