import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "google_mail" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts), nên field duy nhất quan tâm là
 * access_token đã decrypt (mcp-auth tự refresh trước khi trả về). */
export interface GoogleMailConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

function resolveToken(config?: GoogleMailConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Gmail. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng Gmail API v1 — không cần SDK riêng (googleapis), fetch native
 * đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với github-client.ts). */
export async function gmailFetch<T = unknown>(
  path: string,
  config: GoogleMailConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${GMAIL_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gmail API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return (await res.json()) as T;
}

/** Gmail body/attachment dùng base64url (RFC 4648 §5) — giữ nguyên byte nhị phân qua Buffer. */
export function decodeBase64UrlBuffer(data: string): Buffer {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64");
}

export function decodeBase64Url(data: string): string {
  return decodeBase64UrlBuffer(data).toString("utf-8");
}

export function encodeBase64Url(data: string): string {
  return Buffer.from(data, "utf-8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface MailAttachmentPayload {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface BuildRawMimeEmailParams {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
  inReplyTo?: string;
  encodeHeader: (value: string) => string;
  attachments?: readonly MailAttachmentPayload[];
}

function wrapBase64(buf: Buffer): string {
  const raw = buf.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < raw.length; i += 76) {
    lines.push(raw.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

export function buildRawMimeEmail(params: BuildRawMimeEmailParams): string {
  const baseHeaders = [
    `To: ${params.to}`,
    ...(params.cc ? [`Cc: ${params.cc}`] : []),
    ...(params.bcc ? [`Bcc: ${params.bcc}`] : []),
    ...(params.inReplyTo ? [`In-Reply-To: ${params.inReplyTo}`, `References: ${params.inReplyTo}`] : []),
    `Subject: ${params.encodeHeader(params.subject)}`,
    "MIME-Version: 1.0",
  ];
  const attachments = params.attachments ?? [];
  if (attachments.length === 0) {
    return [
      ...baseHeaders,
      "Content-Type: text/plain; charset=UTF-8",
      "",
      params.body,
    ].join("\r\n");
  }
  const boundary = `mcp_mail_${Date.now().toString(36)}`;
  const parts: string[] = [
    ...baseHeaders,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    params.body,
  ];
  for (const att of attachments) {
    const encodedName = params.encodeHeader(att.filename);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${encodedName}"`,
      `Content-Disposition: attachment; filename="${encodedName}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(att.content),
    );
  }
  parts.push(`--${boundary}--`);
  return parts.join("\r\n");
}
