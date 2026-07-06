import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "google_sheets" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts), nên field duy nhất quan tâm là
 * access_token đã decrypt (mcp-auth tự refresh trước khi trả về). */
export interface GoogleSheetsConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

function resolveToken(config?: GoogleSheetsConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Google Sheets. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng Google Sheets API v4 — không cần SDK riêng (googleapis), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với github-client.ts). */
export async function sheetsFetch<T = unknown>(
  path: string,
  config: GoogleSheetsConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${SHEETS_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Sheets API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return (await res.json()) as T;
}
