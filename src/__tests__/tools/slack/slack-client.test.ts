import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { slackFetch } from "@/tools/slack/utils/slack-client.js";
import { AuthenticationError } from "@/core/errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    statusText: status === 200 ? "OK" : "Error",
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe("slackFetch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Slack Web API with the correct base URL and Bearer auth header", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { ok: true, channels: [] }));

    const result = await slackFetch("/conversations.list", { access_token: "xoxp-abc" });

    expect(result).toEqual({ ok: true, channels: [] });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://slack.com/api/conversations.list");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer xoxp-abc" });
  });

  it("only adds Content-Type when the request has a body (POST)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { ok: true }));

    await slackFetch("/conversations.list", { access_token: "t" });
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    await slackFetch("/chat.postMessage", { access_token: "t" }, { method: "POST", body: JSON.stringify({ text: "hi" }) });
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>)["Content-Type"]).toBe("application/json; charset=utf-8");
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(slackFetch("/conversations.list", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error when the HTTP status itself is not ok", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 500,
      statusText: "Internal Server Error",
      ok: false,
      text: async () => "boom",
    } as Response);

    await expect(slackFetch("/conversations.list", { access_token: "t" })).rejects.toThrow(/500/);
  });

  it("throws a descriptive Error when Slack returns HTTP 200 but ok: false (Slack's own error convention)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { ok: false, error: "channel_not_found" }));

    await expect(slackFetch("/conversations.history", { access_token: "t" })).rejects.toThrow(/channel_not_found/);
  });
});
