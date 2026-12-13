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
