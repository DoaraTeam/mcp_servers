import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "slack" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts, user_scope), nên field duy nhất quan
 * tâm là access_token (user token xoxp-) đã decrypt. */
export interface SlackConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const SLACK_API_BASE = "https://slack.com/api";

function resolveToken(config?: SlackConnectionConfig): string {
  const token = config?.access_token;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối Slack. Vào Settings để kết nối trước.");
  }
  return token;
}

interface SlackEnvelope {
  ok: boolean;
  error?: string;
}

/** Gọi thẳng Slack Web API — không cần SDK riêng (@slack/web-api), fetch
 * native đủ dùng cho vài endpoint đơn giản (đồng bộ cách làm với
 * github-client.ts). Slack luôn trả HTTP 200 kể cả khi lỗi — lỗi thật nằm ở
 * field `ok`/`error` trong body, phải tự kiểm tra riêng ngoài `res.ok`. */
export async function slackFetch<T extends SlackEnvelope = SlackEnvelope>(
  path: string,
  config: SlackConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${SLACK_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack API trả lỗi HTTP ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as T;
  if (!data.ok) {
    throw new Error(`Slack API trả lỗi: ${data.error ?? "unknown_error"}`);
  }

  return data;
}

export interface SlackUploadFileParams {
  channelId: string;
  filename: string;
  contentType: string;
  buffer: Buffer;
  title?: string;
  initialComment?: string;
  threadTs?: string;
  config: SlackConnectionConfig | undefined;
}

export async function slackUploadExternalFile(params: SlackUploadFileParams): Promise<{ fileId: string; permalink?: string }> {
  const token = resolveToken(params.config);
  const form = new URLSearchParams({
    filename: params.filename,
    length: String(params.buffer.length),
  });
  const urlRes = await slackFetch<{ ok: boolean; upload_url?: string; file_id?: string }>(
    "/files.getUploadURLExternal",
    params.config,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    },
  );
  if (!urlRes.upload_url || !urlRes.file_id) {
    throw new Error("Slack API không trả về upload_url / file_id.");
  }
  const putRes = await fetch(urlRes.upload_url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": params.contentType,
    },
    body: new Uint8Array(params.buffer),
  });
  if (!putRes.ok) {
    throw new Error(`Upload binary lên Slack thất bại HTTP ${putRes.status}`);
  }
  const doneRes = await slackFetch<{ ok: boolean; files?: Array<{ id?: string; permalink?: string }> }>(
    "/files.completeUploadExternal",
    params.config,
    {
      method: "POST",
      body: JSON.stringify({
        files: [{ id: urlRes.file_id, title: params.title?.trim() || params.filename }],
        channel_id: params.channelId,
        ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
        ...(params.initialComment ? { initial_comment: params.initialComment } : {}),
      }),
    },
  );
  return { fileId: urlRes.file_id, permalink: doneRes.files?.[0]?.permalink };
}
