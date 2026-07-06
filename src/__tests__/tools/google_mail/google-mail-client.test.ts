import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gmailFetch, decodeBase64Url, encodeBase64Url } from "@/tools/google_mail/utils/google-mail-client.js";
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

describe("gmailFetch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Gmail API with the correct base URL and Bearer auth header", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "msg-1" }));

    const result = await gmailFetch("/messages/msg-1", { access_token: "at-abc" });

    expect(result).toEqual({ id: "msg-1" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer at-abc" });
  });

  it("only adds Content-Type when the request has a body (POST)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, {}));

    await gmailFetch("/messages/msg-1", { access_token: "t" });
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    await gmailFetch("/messages/send", { access_token: "t" }, { method: "POST", body: JSON.stringify({ raw: "x" }) });
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(gmailFetch("/messages/msg-1", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error (not silently swallowed) when Gmail returns a non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 404,
      statusText: "Not Found",
      ok: false,
      text: async () => "Not Found",
    } as Response);

    await expect(gmailFetch("/messages/msg-1", { access_token: "t" })).rejects.toThrow(/404/);
  });
});

describe("base64url helpers", () => {
  it("round-trips text through encodeBase64Url/decodeBase64Url", () => {
    const original = "Xin chào — hẹn gặp lại!";
    expect(decodeBase64Url(encodeBase64Url(original))).toBe(original);
  });

  it("strips base64 padding ('=') from the output", () => {
    // "a" -> base64 chuẩn "YQ==" (2 dấu padding) — base64url phải bỏ hết padding
    expect(encodeBase64Url("a")).toBe("YQ");
  });
});
