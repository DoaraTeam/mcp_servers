import { AuthenticationError, ValidationError } from "@/core/errors.js";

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

export const MAX_DRIVE_BINARY_BYTES = 10 * 1024 * 1024; // 10 MB ceiling

export async function driveFetchBuffer(
  path: string,
  config: GoogleDriveConnectionConfig | undefined,
  maxBytes: number = MAX_DRIVE_BINARY_BYTES,
): Promise<Buffer> {
  const res = await driveRequest(path, config);
  const declaredLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ValidationError(`File Drive vượt quá giới hạn ${maxBytes} bytes.`);
  }
  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length > maxBytes) {
    throw new ValidationError(`File Drive vượt quá giới hạn ${maxBytes} bytes (${buffer.length}).`);
  }
  return buffer;
}

export interface UploadBinaryFileParams {
  name?: string;
  mimeType: string;
  buffer: Buffer;
  config: GoogleDriveConnectionConfig | undefined;
  folderId?: string;
  targetFileId?: string;
}

export async function uploadBinaryFile(params: UploadBinaryFileParams): Promise<UploadedDriveFile> {
  const { name, mimeType, buffer, config, folderId, targetFileId } = params;
  if (buffer.length > MAX_DRIVE_BINARY_BYTES) {
    throw new ValidationError(`File upload vượt quá giới hạn ${MAX_DRIVE_BINARY_BYTES} bytes.`);
  }
  const token = resolveToken(config);
  const boundary = "mcp_drive_binary_boundary";
  const cleanTargetId = targetFileId?.trim();
  let uploadUrl = `${DRIVE_UPLOAD_BASE}?uploadType=multipart&fields=id,name,webViewLink`;
  let method: "POST" | "PATCH" = "POST";
  const metadataObj: Record<string, unknown> = {};
  if (name?.trim()) {
    metadataObj.name = name.trim();
  }
  if (cleanTargetId) {
    uploadUrl = `${DRIVE_UPLOAD_BASE}/${encodeURIComponent(cleanTargetId)}?uploadType=multipart&fields=id,name,webViewLink`;
    method = "PATCH";
  } else if (folderId) {
    metadataObj.parents = [folderId];
  }
  const metadata = JSON.stringify(metadataObj);

  const headerPart = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    "utf8",
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--`, "utf8");
  const payload = Buffer.concat([headerPart, buffer, footerPart]);

  const res = await fetch(uploadUrl, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body: payload,
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Google Drive API trả lỗi ${res.status} ${res.statusText}: ${errBody.slice(0, 300)}`);
  }
  return (await res.json()) as UploadedDriveFile;
}
