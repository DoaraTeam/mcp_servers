import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getAuthContextByProvider } from "../../core/mcp-auth-client.js";
import { AuthenticationError } from "../../core/errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as Response;
}

describe("getAuthContextByProvider", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    process.env.MCP_AUTH_BASE_URL = "http://mcp-auth.test";
    process.env.MCP_AUTH_CLIENT_ID = "test-client-id";
    process.env.MCP_AUTH_CLIENT_SECRET = "test-client-secret";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
  });

  it("fetches the credential from mcp_auth with Basic auth + owner_id query param", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { data: { config: { personal_access_token: "ghp_abc" } } }));

    const config = await getAuthContextByProvider<{ personal_access_token: string }>("owner-1", "github");

    expect(config).toEqual({ personal_access_token: "ghp_abc" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("http://mcp-auth.test/credentials/github/by-owner?owner_id=owner-1");
    expect(init?.headers).toEqual({
      Authorization: `Basic ${Buffer.from("test-client-id:test-client-secret").toString("base64")}`,
    });
  });

  it("caches the result — a second call within TTL does not call fetch again", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { data: { config: { host: "db.internal" } } }));

    await getAuthContextByProvider("owner-cache-1", "sql_server");
    await getAuthContextByProvider("owner-cache-1", "sql_server");

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keys the cache by (ownerId, provider) — different owner triggers a fresh fetch", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { data: { config: {} } }));

    await getAuthContextByProvider("owner-a", "github");
    await getAuthContextByProvider("owner-b", "github");

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("throws AuthenticationError with a user-facing message on 404 (not connected)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(404, {}));

    await expect(getAuthContextByProvider("owner-404", "github")).rejects.toThrow(AuthenticationError);
    await expect(getAuthContextByProvider("owner-404b", "github")).rejects.toThrow(/Chưa kết nối github/);
  });

  it("throws AuthenticationError on any other non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(500, {}));

    await expect(getAuthContextByProvider("owner-500", "github")).rejects.toThrow(/HTTP 500/);
  });

  it("throws AuthenticationError when MCP_AUTH_BASE_URL is missing", async () => {
    delete process.env.MCP_AUTH_BASE_URL;

    await expect(getAuthContextByProvider("owner-x", "github")).rejects.toThrow(/MCP_AUTH_BASE_URL/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws AuthenticationError when MCP_AUTH_CLIENT_ID/SECRET is missing", async () => {
    delete process.env.MCP_AUTH_CLIENT_ID;

    await expect(getAuthContextByProvider("owner-y", "github")).rejects.toThrow(/MCP_AUTH_CLIENT_ID/);
  });
});
