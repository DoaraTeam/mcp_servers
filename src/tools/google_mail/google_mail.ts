import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { gmailFetch, decodeBase64Url, encodeBase64Url, type GoogleMailConnectionConfig } from "@/tools/google_mail/utils/google-mail-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_mail";

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  mimeType?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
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

export function registerGoogleMailTools(server: McpServer) {
  // 1. TOOL: LIST EMAILS (khám phá — tìm messageId trước khi đọc nội dung đầy đủ)
  server.registerTool(
    "list_emails",
    {
      description:
        "Tìm/liệt kê email theo cú pháp tìm kiếm Gmail (VD 'from:boss@x.com is:unread', 'subject:invoice'), trả về người gửi, tiêu đề, ngày, đoạn preview. Dùng khi user hỏi có email nào, hoặc cần đúng messageId trước khi gọi read_email. KHÔNG trả nội dung đầy đủ email.",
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

        const text = [
          `From: ${getHeader(headers, "From")}`,
          `To: ${getHeader(headers, "To")}`,
          `Subject: ${getHeader(headers, "Subject")}`,
          `Date: ${getHeader(headers, "Date")}`,
          "",
          body,
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      }),
    ),
  );

  // 3. TOOL: SEND EMAIL (hành động — gửi email THẬT thay mặt user)
  server.registerTool(
    "send_email",
    {
      description:
        "Gửi 1 email mới thay mặt user. Đây là hành động THAY ĐỔI dữ liệu thật (email sẽ thật sự được gửi đi) — chỉ dùng khi user rõ ràng muốn gửi email, không tự ý gửi khi chỉ đang hỏi thông tin hoặc soạn nội dung.",
      inputSchema: {
        to: z.string().describe("Email người nhận, nhiều người ngăn cách bởi dấu phẩy"),
        subject: z.string().describe("Tiêu đề email"),
        body: z.string().describe("Nội dung email (plain text)"),
        cc: z.string().optional().describe("Email CC, nhiều người ngăn cách bởi dấu phẩy"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "send_email",
      withAuthContext(
        PROVIDER,
        async (
          { to, subject, body, cc }: { to: string; subject: string; body: string; cc?: string },
          config: GoogleMailConnectionConfig | undefined,
        ) => {
          const raw = [
            `To: ${to}`,
            ...(cc ? [`Cc: ${cc}`] : []),
            `Subject: ${encodeMimeHeader(subject)}`,
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=UTF-8",
            "",
            body,
          ].join("\r\n");

          const result = await gmailFetch<GmailSendResult>("/messages/send", config, {
            method: "POST",
            body: JSON.stringify({ raw: encodeBase64Url(raw) }),
          });

          return { content: [{ type: "text" as const, text: `Đã gửi email tới ${to} (id: ${result.id})` }] };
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
