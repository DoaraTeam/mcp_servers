import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "notion" — provider này KHÔNG phải
 * OAuth (mcp_auth/src/constants/providers.ts khai type "api_key"), user tự
 * dán Integration Token vào form lúc connect. Field duy nhất quan tâm là
 * chính token đó, KHÔNG có access_token/refresh_token như Google. */
export interface NotionConnectionConfig {
  api_key?: string;
}

const NOTION_API_BASE = "https://api.notion.com/v1";
// Notion BẮT BUỘC header này, cố định theo version API đang code (không phải
// version tài khoản/token) — https://developers.notion.com/reference/versioning
const NOTION_VERSION = "2022-06-28";

function resolveToken(config?: NotionConnectionConfig): string {
  const token = config?.api_key;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Notion. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng Notion API v1 — không cần SDK riêng (@notionhq/client), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với
 * google-sheets-client.ts/google-docs-client.ts). */
export async function notionFetch<T = unknown>(
  path: string,
  config: NotionConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${NOTION_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": NOTION_VERSION,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Notion API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return (await res.json()) as T;
}
