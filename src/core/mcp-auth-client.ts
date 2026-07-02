import { AuthenticationError } from "./errors.js";
import { createLogger } from "./logger.js";
import type { ConnectionConfigInput } from "../tools/sql_server/utils/db.js";

const log = createLogger({ module: "mcp-auth-client" });

interface CacheEntry {
  config: ConnectionConfigInput | undefined;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, CacheEntry>();

function basicAuthHeader(): string {
  const clientId = process.env.MCP_AUTH_CLIENT_ID;
  const clientSecret = process.env.MCP_AUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new AuthenticationError(
      "mcp_server chưa cấu hình MCP_AUTH_CLIENT_ID / MCP_AUTH_CLIENT_SECRET"
    );
  }
  return Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
}

/**
 * Lấy credential thật (đã decrypt) của owner cho 1 provider, gọi trực tiếp
 * mcp-auth bằng Basic auth riêng của mcp_server — không qua owner_token.
 * mcp-auth tự xử lý refresh OAuth token (nếu có) trước khi trả về.
 */
export async function getAuthContextByProvider(
  ownerId: string,
  provider: string
): Promise<ConnectionConfigInput | undefined> {
  const cacheKey = `${ownerId}:${provider}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    log.debug({ ownerId, provider }, "Auth context cache hit");
    return cached.config;
  }

  const baseUrl = process.env.MCP_AUTH_BASE_URL;
  if (!baseUrl) {
    throw new AuthenticationError("mcp_server chưa cấu hình MCP_AUTH_BASE_URL");
  }

  const url = new URL(`/credentials/${provider}/by-owner`, baseUrl);
  url.searchParams.set("owner_id", ownerId);

  log.info({ ownerId, provider }, "Fetching credential from mcp_auth");
  const res = await fetch(url, {
    headers: { Authorization: `Basic ${basicAuthHeader()}` },
  });

  if (res.status === 404) {
    log.warn({ ownerId, provider }, "No credential found in mcp_auth for owner/provider");
    throw new AuthenticationError(`Chưa kết nối ${provider}. Vào Cài đặt để kết nối trước khi dùng.`);
  }
  if (!res.ok) {
    log.error({ ownerId, provider, status: res.status }, "mcp_auth request failed");
    throw new AuthenticationError(`Không thể lấy credential cho ${provider} (HTTP ${res.status})`);
  }

  const body = (await res.json()) as { data?: { config?: ConnectionConfigInput } };
  const config = body.data?.config;

  log.info({ ownerId, provider }, "Credential fetched and cached");
  cache.set(cacheKey, { config, expiresAt: Date.now() + CACHE_TTL_MS });
  return config;
}
