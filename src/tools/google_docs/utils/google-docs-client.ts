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

const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3/files";
const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

export interface CreatedGoogleDocFile {
  id: string;
  name: string;
  webViewLink?: string;
}

/** Upload HTML lên Drive và chuyển trực tiếp thành Google Doc native (giữ nguyên Heading, bảng, list, chữ đậm/nghiêng). */
export async function createGoogleDocFromHtml(params: {
  title: string;
  html: string;
  folderId?: string;
  config: GoogleDocsConnectionConfig | undefined;
}): Promise<CreatedGoogleDocFile> {
  const token = resolveToken(params.config);
  const boundary = "mcp_docs_html_boundary";
  const metadataObj: Record<string, unknown> = {
    name: params.title,
    mimeType: GOOGLE_DOC_MIME,
  };
  if (params.folderId?.trim()) {
    metadataObj.parents = [params.folderId.trim()];
  }
  const metadata = JSON.stringify(metadataObj);
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: text/html; charset=UTF-8\r\n\r\n` +
    `${params.html}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    `${DRIVE_UPLOAD_BASE}?uploadType=multipart&fields=id,name,webViewLink`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );

  if (!res.ok) {
    const errBody = await res.text();
    const err = new Error(
      `Google Drive HTML import trả lỗi ${res.status} ${res.statusText}: ${errBody.slice(0, 300)}`,
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  return (await res.json()) as CreatedGoogleDocFile;
}
