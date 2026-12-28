import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "google_calendar" — provider này là
 * OAuth (mcp_auth/src/constants/providers.ts), nên field duy nhất quan tâm là
 * access_token đã decrypt (mcp-auth tự refresh trước khi trả về), đồng bộ
 * với google-sheets-client.ts/google-docs-client.ts. */
export interface GoogleCalendarConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";

function resolveToken(config?: GoogleCalendarConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Google Calendar. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng Google Calendar API v3 — không cần SDK riêng (googleapis), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với
 * google-sheets-client.ts/google-docs-client.ts). */
export async function calendarFetch<T = unknown>(
  path: string,
  config: GoogleCalendarConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${CALENDAR_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Calendar API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}
