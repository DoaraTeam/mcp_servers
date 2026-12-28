import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  buildRawMimeEmail,
  gmailFetch,
  decodeBase64Url,
  decodeBase64UrlBuffer,
  encodeBase64Url,
  type MailAttachmentPayload,
  type GoogleMailConnectionConfig,
} from "@/tools/google_mail/utils/google-mail-client.js";
import {
  resolveSafeTurnFilePath,
  sanitizeArtifactFilename,
  sanitizeTurnId,
} from "@/core/turn-artifacts.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_mail";
const MAX_EMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_SEND_ATTACHMENTS_BYTES = 20 * 1024 * 1024;

const ATTACHMENT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

interface SendEmailAttachmentArg {
  turnId?: string;
  filePath?: string;
  workspaceOutputId?: string;
  filename?: string;
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  filename?: string;
  mimeType?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; data?: string; size?: number };
  parts?: GmailPart[];
}

interface GmailAttachmentMeta {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

interface GmailAttachmentData {
  size?: number;
  data?: string;
}

interface GmailMessage {
  id: string;
  snippet?: string;
  payload?: GmailPart;
}

interface GmailListResponse {
  messages?: { id: string; threadId: string }[];
}

interface GmailSendResult {
  id: string;
}

function getHeader(headers: GmailHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/**
 * Non-ASCII MIME headers must use RFC 2047 encoded-words. Keep each encoded-word
 * below the RFC limit of 75 characters by limiting its UTF-8 payload to 45 bytes.
 */
function encodeMimeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;

  const chunks: string[] = [];
  let chunk = "";

  for (const character of value) {
    if (chunk && Buffer.byteLength(chunk + character, "utf8") > 45) {
      chunks.push(chunk);
      chunk = character;
    } else {
      chunk += character;
    }
  }
  if (chunk) chunks.push(chunk);

  return chunks
    .map((part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`)
    .join("\r\n ");
}

// Gmail trả nội dung dạng cây parts đa cấp (multipart/alternative, multipart/mixed...) —
// đi tìm text/plain trước, chỉ dùng text/html khi không có bản plain nào.
function extractBody(part: GmailPart | undefined, preferredMimeType: string): string {
  if (!part) return "";
  if (part.mimeType === preferredMimeType && part.body?.data) return decodeBase64Url(part.body.data);
  for (const child of part.parts ?? []) {
    const text = extractBody(child, preferredMimeType);
    if (text) return text;
  }
  return "";
}

function extractPlainTextBody(part: GmailPart | undefined): string {
  return extractBody(part, "text/plain") || extractBody(part, "text/html");
}

function collectEmailAttachments(part: GmailPart | undefined): GmailAttachmentMeta[] {
  if (!part) return [];
  const items: GmailAttachmentMeta[] = [];
  if (part.filename && part.body?.attachmentId) {
    items.push({
      attachmentId: part.body.attachmentId,
      filename: part.filename,
      mimeType: part.mimeType ?? "application/octet-stream",
      size: part.body.size ?? 0,
    });
  }
  for (const child of part.parts ?? []) {
    items.push(...collectEmailAttachments(child));
  }
  return items;
}

function normalizeAttachmentName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .trim()
    .toLowerCase();
}

function resolveTargetAttachment(
  attachments: GmailAttachmentMeta[],
  requestedId: string | undefined,
  requestedFilename: string | undefined,
): GmailAttachmentMeta {
  if (attachments.length === 0) {
    throw new ValidationError("Email này không có file đính kèm nào.");
  }
  if (requestedId) {
    const byId = attachments.find((item) => item.attachmentId === requestedId);
    if (byId) return byId;
  }
  if (requestedFilename) {
    const normalizedTarget = normalizeAttachmentName(requestedFilename);
    const byName = attachments.find(
      (item) => normalizeAttachmentName(item.filename) === normalizedTarget,
    );
    if (byName) return byName;
  }
  if (attachments.length === 1) {
    return attachments[0]!;
  }
  const available = attachments.map((a) => `${a.filename} (id=${a.attachmentId})`).join(", ");
  throw new ValidationError(
    `Email có nhiều file đính kèm — vui lòng truyền rõ attachmentId hoặc filename (${available}).`,
  );
}

export function registerGoogleMailTools(server: McpServer) {
  // 1. TOOL: LIST EMAILS (khám phá — tìm messageId trước khi đọc nội dung đầy đủ)
  server.registerTool(
    "list_emails",
    {
      description:
        "Tìm/liệt kê email theo cú pháp tìm kiếm Gmail (VD 'from:boss@x.com is:unread', 'subject:invoice', 'has:attachment filename:pdf'), trả về người gửi, tiêu đề, ngày, đoạn preview. Lưu ý: token `#inbox/FMfc...` trên URL web Gmail KHÔNG phải query/messageId API — hãy tìm theo từ khóa/người gửi/file đính kèm và chuyển ngay sang read_email khi đã có ứng viên khớp, không gọi list_emails lặp lại nhiều lần.",
      inputSchema: {
        query: z.string().optional().describe("Cú pháp tìm kiếm Gmail, để trống lấy email gần đây nhất"),
        maxResults: z.number().int().min(1).max(50).optional().describe("Số email tối đa, mặc định 10"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_emails",
      withAuthContext(PROVIDER, async ({ query, maxResults }: { query?: string; maxResults?: number }, config: GoogleMailConnectionConfig | undefined) => {
        const params = new URLSearchParams({ maxResults: String(maxResults ?? 10) });
        if (query) params.set("q", query);

        const list = await gmailFetch<GmailListResponse>(`/messages?${params}`, config);
        const ids = list.messages ?? [];

        const details = await Promise.all(
          ids.map((m) =>
            gmailFetch<GmailMessage>(
              `/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
              config,
            ),
          ),
        );

        const summary = details.map((msg) => ({
          id: msg.id,
          from: getHeader(msg.payload?.headers, "From"),
          subject: getHeader(msg.payload?.headers, "Subject"),
          date: getHeader(msg.payload?.headers, "Date"),
          snippet: msg.snippet,
        }));

        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: READ EMAIL (dữ liệu thật — nội dung đầy đủ 1 email cụ thể)
  server.registerTool(
    "read_email",
    {
      description:
        "Đọc nội dung đầy đủ (người gửi, người nhận, tiêu đề, ngày, nội dung text) của 1 email theo messageId. Cần đúng messageId — nếu chưa chắc, gọi list_emails trước.",
      inputSchema: {
        messageId: z.string().describe("ID email, lấy từ list_emails"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "read_email",
      withAuthContext(PROVIDER, async ({ messageId }: { messageId: string }, config: GoogleMailConnectionConfig | undefined) => {
        const msg = await gmailFetch<GmailMessage>(`/messages/${messageId}?format=full`, config);
        const headers = msg.payload?.headers;
        const body = extractPlainTextBody(msg.payload) || msg.snippet || "";
        const attachments = collectEmailAttachments(msg.payload);

        const sections = [
          `From: ${getHeader(headers, "From")}`,
          `To: ${getHeader(headers, "To")}`,
          `Subject: ${getHeader(headers, "Subject")}`,
          `Date: ${getHeader(headers, "Date")}`,
          "",
          body,
        ];
        if (attachments.length > 0) {
          sections.push("", "Attachments:");
          for (const att of attachments) {
            sections.push(
              `- filename="${att.filename}" | mimeType=${att.mimeType} | size=${att.size} | attachmentId="${att.attachmentId}"`,
            );
          }
        }

        return { content: [{ type: "text" as const, text: sections.join("\n") }] };
      }),
    ),
  );

  // 3. TOOL: SEND EMAIL (hành động — gửi email THẬT thay mặt user)
  server.registerTool(
    "send_email",
    {
      description:
        "Gửi 1 email mới (hoặc trả lời đúng thread qua threadId) thay mặt user, hỗ trợ đính kèm file kết quả từ /tmp/artifacts hoặc workspaceOutputId. Chỉ dùng khi user rõ ràng muốn gửi email.",
      inputSchema: {
        to: z.string().describe("Email người nhận, nhiều người ngăn cách bởi dấu phẩy"),
        subject: z.string().describe("Tiêu đề email"),
        body: z.string().describe("Nội dung email (plain text)"),
        cc: z.string().optional().describe("Email CC, nhiều người ngăn cách bởi dấu phẩy"),
        bcc: z.string().optional().describe("Email BCC, nhiều người ngăn cách bởi dấu phẩy"),
        threadId: z.string().optional().describe("ID thread Gmail nếu muốn reply vào đúng luồng"),
        inReplyTo: z.string().optional().describe("Message-ID RFC 2822 của email gốc cần trả lời"),
        turnId: z.string().optional().describe("Turn ID mặc định nếu attachments không ghi turnId riêng"),
        attachments: z
          .array(
            z.object({
              turnId: z.string().optional(),
              filePath: z.string().optional(),
              workspaceOutputId: z.string().optional(),
              filename: z.string().optional(),
            }),
          )
          .max(10)
          .optional()
          .describe("Danh sách tệp đính kèm từ artifact hoặc workspaceOutputId (tối đa 20MB tổng)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "send_email",
      withAuthContext(
        PROVIDER,
        async (
          args: {
            to: string;
            subject: string;
            body: string;
            cc?: string;
            bcc?: string;
            threadId?: string;
            inReplyTo?: string;
            turnId?: string;
            attachments?: SendEmailAttachmentArg[];
          },
          config: GoogleMailConnectionConfig | undefined,
        ) => {
          const loadedAttachments: MailAttachmentPayload[] = [];
          let totalBytes = 0;
          for (const item of args.attachments ?? []) {
            const tid = item.turnId?.trim() || args.turnId?.trim();
            const fpath = item.filePath?.trim();
            if (!tid || !fpath) {
              throw new ValidationError("Mỗi mục attachment cần có filePath + turnId (hoặc workspaceOutputId đã pre-stage).");
            }
            const absPath = resolveSafeTurnFilePath(tid, fpath);
            const buf = await fs.promises.readFile(absPath);
            totalBytes += buf.length;
            if (totalBytes > MAX_TOTAL_SEND_ATTACHMENTS_BYTES) {
              throw new ValidationError("Tổng dung lượng tệp đính kèm vượt quá 20MB.");
            }
            const displayFilename = sanitizeArtifactFilename(item.filename?.trim() || path.basename(absPath));
            const ext = path.extname(displayFilename).toLowerCase();
            loadedAttachments.push({
              filename: displayFilename,
              mimeType: ATTACHMENT_MIME_BY_EXT[ext] ?? "application/octet-stream",
              content: buf,
            });
          }
          const raw = buildRawMimeEmail({
            to: args.to,
            subject: args.subject,
            body: args.body,
            cc: args.cc,
            bcc: args.bcc,
            inReplyTo: args.inReplyTo,
            encodeHeader: encodeMimeHeader,
            attachments: loadedAttachments,
          });
          const payload: Record<string, string> = { raw: encodeBase64Url(raw) };
          if (args.threadId?.trim()) payload.threadId = args.threadId.trim();

          const result = await gmailFetch<GmailSendResult>("/messages/send", config, {
            method: "POST",
            body: JSON.stringify(payload),
          });

          const attachSummary = loadedAttachments.length > 0 ? `, đính kèm ${loadedAttachments.length} tệp` : "";
          return { content: [{ type: "text" as const, text: `Đã gửi email tới ${args.to} (id: ${result.id}${attachSummary})` }] };
        },
      ),
    ),
  );

  // 3.1. TOOL: DOWNLOAD EMAIL ATTACHMENT TO ARTIFACTS (lưu trực tiếp vào /tmp/artifacts/{turnId}/ cho sandbox)
  server.registerTool(
    "download_email_attachment_to_artifacts",
    {
      description:
        "Tải file đính kèm (.xlsx, .csv, .pdf... tối đa 10MB) từ 1 email Gmail về /tmp/artifacts/{turnId}/ để Python sandbox đọc trực tiếp mà không đẩy nội dung nhị phân vào context LLM.",
      inputSchema: {
        messageId: z.string().describe("ID email lấy từ list_emails / read_email"),
        turnId: z.string().describe("Turn ID để lưu vào /tmp/artifacts/{turnId}/"),
        attachmentId: z
          .string()
          .optional()
          .describe("ID file đính kèm (từ read_email); bỏ trống nếu email chỉ có 1 file đính kèm hoặc khớp theo filename"),
        filename: z.string().optional().describe("Tên file đích (mặc định dùng tên gốc của attachment đã làm sạch)"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "download_email_attachment_to_artifacts",
      withAuthContext(
        PROVIDER,
        async (
          {
            messageId,
            turnId,
            attachmentId,
            filename,
          }: {
            messageId: string;
            turnId: string;
            attachmentId?: string;
            filename?: string;
          },
          config: GoogleMailConnectionConfig | undefined,
        ) => {
          const safeTurnId = sanitizeTurnId(turnId);
          const msg = await gmailFetch<GmailMessage>(`/messages/${messageId}?format=full`, config);
          const target = resolveTargetAttachment(
            collectEmailAttachments(msg.payload),
            attachmentId?.trim(),
            filename,
          );
          if (target.size > MAX_EMAIL_ATTACHMENT_BYTES) {
            throw new ValidationError(
              `File đính kèm "${target.filename}" vượt quá giới hạn 10MB (${target.size} bytes).`,
            );
          }

          const payload = await gmailFetch<GmailAttachmentData>(
            `/messages/${messageId}/attachments/${target.attachmentId}`,
            config,
          );
          if (!payload.data) {
            throw new ValidationError(`Attachment "${target.filename}" không có dữ liệu tải về.`);
          }

          const buffer = decodeBase64UrlBuffer(payload.data);
          if (buffer.length > MAX_EMAIL_ATTACHMENT_BYTES) {
            throw new ValidationError(
              `File đính kèm "${target.filename}" vượt quá giới hạn 10MB (${buffer.length} bytes).`,
            );
          }

          const safeName = sanitizeArtifactFilename(filename?.trim() || target.filename);
          const targetPath = resolveSafeTurnFilePath(safeTurnId, safeName);
          await fs.promises.writeFile(targetPath, buffer);

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    status: "saved_to_artifacts",
                    turnId: safeTurnId,
                    messageId,
                    attachmentId: target.attachmentId,
                    filename: safeName,
                    containerPath: `/tmp/artifacts/${safeTurnId}/${safeName}`,
                    byteSize: buffer.length,
                    mimeType: target.mimeType,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        },
      ),
    ),
  );

  // 4. RESOURCE: UNREAD EMAILS
  server.registerResource(
    "unread-emails",
    "resource://gmail/unread",
    { description: "List of recently unread emails", mimeType: "application/json" },
    withAuthContext(PROVIDER, async (_uri: URL, config: GoogleMailConnectionConfig | undefined) => {
      const list = await gmailFetch<GmailListResponse>(`/messages?q=is:unread&maxResults=10`, config);
      const ids = list.messages ?? [];
      const details = await Promise.all(
        ids.map((m) =>
          gmailFetch<GmailMessage>(`/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`, config)
        )
      );
      const summary = details.map((msg) => ({
        id: msg.id,
        from: getHeader(msg.payload?.headers, "From"),
        subject: getHeader(msg.payload?.headers, "Subject"),
        snippet: msg.snippet,
      }));
      return {
        contents: [{ uri: "resource://gmail/unread", mimeType: "application/json", text: JSON.stringify(summary, null, 2) }]
      };
    })
  );

  // 5. PROMPT: DRAFT REPLY
  server.registerPrompt(
    "draft_reply",
    {
      description: "Draft a reply to a specific email",
      argsSchema: {
        messageId: z.string().describe("The ID of the email to reply to")
      }
    },
    ({ messageId }) => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `Read the email with ID ${messageId}, then draft a polite and professional reply and send it.`
          }
        }]
      };
    }
  );
}
