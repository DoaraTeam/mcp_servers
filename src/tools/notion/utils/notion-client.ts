import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "notion" — ĐÃ đổi từ "api_key" (Internal
 * Integration, dán tay token) sang OAuth thật (Public Integration,
 * mcp_auth/src/constants/providers.ts) để đồng bộ trải nghiệm với Google/Slack/
 * GitHub. Field quan tâm giờ là access_token (mcp-auth tự lo phần OAuth,
 * Notion không có refresh_token/hết hạn — xem services/oauth/notion.ts). */
export interface NotionConnectionConfig {
  access_token?: string;
}

const NOTION_API_BASE = "https://api.notion.com/v1";
// Notion BẮT BUỘC header này, cố định theo version API đang code (không phải
// version tài khoản/token) — https://developers.notion.com/reference/versioning
const NOTION_VERSION = "2022-06-28";

function resolveToken(config?: NotionConnectionConfig): string {
  const token = config?.access_token;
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
