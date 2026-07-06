import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "google_docs" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts), nên field duy nhất quan tâm là
 * access_token đã decrypt (mcp-auth tự refresh trước khi trả về). */
export interface GoogleDocsConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const DOCS_API_BASE = "https://docs.googleapis.com/v1/documents";

function resolveToken(config?: GoogleDocsConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Google Docs. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng Google Docs API v1 — không cần SDK riêng (googleapis), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với github-client.ts). */
export async function docsFetch<T = unknown>(
  path: string,
  config: GoogleDocsConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${DOCS_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Docs API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return (await res.json()) as T;
}
