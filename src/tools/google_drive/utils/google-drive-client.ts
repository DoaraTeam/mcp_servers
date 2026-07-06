import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "google_drive" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts), nên field duy nhất quan tâm là
 * access_token đã decrypt (mcp-auth tự refresh trước khi trả về). */
export interface GoogleDriveConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3/files";

function resolveToken(config?: GoogleDriveConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Google Drive. Vào Settings để kết nối trước.");
  }
  return token;
}

async function driveRequest(
  path: string,
  config: GoogleDriveConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<Response> {
  const token = resolveToken(config);

  const res = await fetch(`${DRIVE_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Drive API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return res;
}

/** Gọi thẳng Google Drive API v3 — không cần SDK riêng (googleapis), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với github-client.ts). */
export async function driveFetch<T = unknown>(
  path: string,
  config: GoogleDriveConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const res = await driveRequest(path, config, init);
  return (await res.json()) as T;
}

/** Endpoint export/alt=media trả về raw content (text/csv/binary...), KHÔNG phải JSON. */
export async function driveFetchText(path: string, config: GoogleDriveConnectionConfig | undefined): Promise<string> {
  const res = await driveRequest(path, config);
  return res.text();
}

export interface UploadedDriveFile {
  id: string;
  name: string;
  webViewLink?: string;
}

/** Multipart upload đơn giản (metadata JSON + nội dung text) — đủ dùng để tạo
 * file text mới, không cần resumable upload cho file lớn/binary. */
export async function uploadTextFile(
  name: string,
  content: string,
  config: GoogleDriveConnectionConfig | undefined,
  folderId?: string,
): Promise<UploadedDriveFile> {
  const token = resolveToken(config);
  const boundary = "mcp_drive_boundary";
  const metadata = JSON.stringify({ name, ...(folderId ? { parents: [folderId] } : {}) });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: text/plain; charset=UTF-8\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--`;

  const res = await fetch(`${DRIVE_UPLOAD_BASE}?uploadType=multipart&fields=id,name,webViewLink`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Google Drive API trả lỗi ${res.status} ${res.statusText}: ${errBody.slice(0, 300)}`);
  }

  return (await res.json()) as UploadedDriveFile;
}
