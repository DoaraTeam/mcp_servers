import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { driveFetch, driveFetchText, uploadTextFile, type GoogleDriveConnectionConfig } from "@/tools/google_drive/utils/google-drive-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_drive";
const GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps.";
// Giới hạn để tránh tràn context LLM — file lớn hơn chỉ trả metadata + link.
const MAX_CONTENT_CHARS = 100_000;

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
}

interface DriveFileList {
  files?: DriveFile[];
}

// Google Docs/Sheets/Slides không có nội dung "thô" để tải trực tiếp — phải
// export sang 1 format cụ thể trước.
function exportMimeTypeFor(mimeType: string): string {
  if (mimeType.includes("spreadsheet")) return "text/csv";
  return "text/plain";
}

export function registerGoogleDriveTools(server: McpServer) {
  // 1. TOOL: LIST DRIVE FILES (khám phá — tìm fileId trước khi đọc nội dung)
  server.registerTool(
    "list_drive_files",
    {
      description:
        "Tìm/liệt kê file trên Google Drive (tên, mimeType, thời gian sửa, link). Dùng khi user hỏi có file/folder nào, hoặc cần biết đúng fileId trước khi gọi get_drive_file_content. Hỗ trợ cú pháp query của Drive, VD \"name contains 'báo cáo'\" hoặc \"'<folderId>' in parents\".",
      inputSchema: {
        query: z.string().optional().describe("Drive search query (cú pháp Drive API), để trống lấy các file sửa gần đây nhất"),
        maxResults: z.number().int().min(1).max(50).optional().describe("Số file tối đa, mặc định 20"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_drive_files",
      withAuthContext(PROVIDER, async ({ query, maxResults }: { query?: string; maxResults?: number }, config: GoogleDriveConnectionConfig | undefined) => {
        const params = new URLSearchParams({
          pageSize: String(maxResults ?? 20),
          fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
          orderBy: "modifiedTime desc",
        });
        if (query) params.set("q", query);

        const result = await driveFetch<DriveFileList>(`/files?${params}`, config);
        return { content: [{ type: "text" as const, text: JSON.stringify(result.files ?? [], null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: GET DRIVE FILE CONTENT (dữ liệu thật — nội dung 1 file cụ thể)
  server.registerTool(
    "get_drive_file_content",
    {
      description:
        "Đọc nội dung dạng text của 1 file Drive theo fileId. Google Docs/Sheets/Slides tự động export sang text/CSV; file thường (txt, csv, md...) tải trực tiếp. File nhị phân (ảnh, PDF scan...) hoặc quá lớn sẽ KHÔNG đọc được nội dung — chỉ trả về metadata + link để mở trực tiếp. Cần đúng fileId — nếu chưa chắc, gọi list_drive_files trước.",
      inputSchema: {
        fileId: z.string().describe("ID của file, lấy từ URL Drive hoặc từ list_drive_files"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_drive_file_content",
      withAuthContext(PROVIDER, async ({ fileId }: { fileId: string }, config: GoogleDriveConnectionConfig | undefined) => {
        const meta = await driveFetch<DriveFile>(`/files/${fileId}?fields=name,mimeType,size,webViewLink`, config);

        if (meta.mimeType.startsWith(GOOGLE_NATIVE_PREFIX)) {
          const exportMime = exportMimeTypeFor(meta.mimeType);
          const text = await driveFetchText(`/files/${fileId}/export?mimeType=${encodeURIComponent(exportMime)}`, config);
          return { content: [{ type: "text" as const, text: `# ${meta.name}\n\n${text.slice(0, MAX_CONTENT_CHARS)}` }] };
        }

        const size = meta.size ? Number(meta.size) : 0;
        if (size > MAX_CONTENT_CHARS) {
          return {
            content: [
              {
                type: "text" as const,
                text: `File "${meta.name}" quá lớn (${size} bytes) để đọc trực tiếp — mở tại: ${meta.webViewLink}`,
              },
            ],
          };
        }

        const text = await driveFetchText(`/files/${fileId}?alt=media`, config);
        return { content: [{ type: "text" as const, text: `# ${meta.name}\n\n${text.slice(0, MAX_CONTENT_CHARS)}` }] };
      }),
    ),
  );

  // 3. TOOL: UPLOAD TEXT FILE (hành động — tạo file MỚI trên Drive, không sửa file có sẵn)
  server.registerTool(
    "upload_text_file",
    {
      description:
        "Tạo 1 file text MỚI trên Google Drive với nội dung cho trước. Đây là hành động THAY ĐỔI dữ liệu thật trên Drive — chỉ dùng khi user rõ ràng muốn tạo/lưu file, không tự ý tạo khi chỉ đang hỏi thông tin.",
      inputSchema: {
        name: z.string().describe("Tên file, VD 'ghi-chu.txt'"),
        content: z.string().describe("Nội dung text của file"),
        folderId: z.string().optional().describe("ID folder đích, để trống sẽ lưu vào My Drive"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "upload_text_file",
      withAuthContext(
        PROVIDER,
        async (
          { name, content, folderId }: { name: string; content: string; folderId?: string },
          config: GoogleDriveConnectionConfig | undefined,
        ) => {
          const file = await uploadTextFile(name, content, config, folderId);
          return { content: [{ type: "text" as const, text: `Đã tạo file "${file.name}": ${file.webViewLink}` }] };
        },
      ),
    ),
  );

  // 4. RESOURCE: RECENT FILES
  server.registerResource(
    "recent-drive-files",
    "resource://drive/recent",
    { description: "List of recently modified files", mimeType: "application/json" },
    withAuthContext(PROVIDER, async (_uri: URL, config: GoogleDriveConnectionConfig | undefined) => {
      const params = new URLSearchParams({
        pageSize: "10",
        fields: "files(id,name,mimeType,webViewLink)",
        orderBy: "modifiedTime desc",
      });
      const result = await driveFetch<DriveFileList>(`/files?${params}`, config);
      return {
        contents: [{ uri: "resource://drive/recent", mimeType: "application/json", text: JSON.stringify(result.files ?? [], null, 2) }]
      };
    })
  );

  // 5. PROMPT: SUMMARIZE FILE
  server.registerPrompt(
    "summarize_file",
    {
      description: "Summarize a file from Google Drive",
      argsSchema: {
        fileId: z.string().describe("The ID of the file to summarize")
      }
    },
    ({ fileId }) => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `Read the content of the file with ID ${fileId} from Google Drive and provide a detailed summary.`
          }
        }]
      };
    }
  );
}
