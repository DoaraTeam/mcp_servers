import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { docsFetch } from "@/tools/google_docs/utils/google-docs-client.js";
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

describe("docsFetch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Google Docs API with the correct base URL and Bearer auth header", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { title: "Notes" }));

    const result = await docsFetch("/doc-1", { access_token: "at-abc" });

    expect(result).toEqual({ title: "Notes" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://docs.googleapis.com/v1/documents/doc-1");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer at-abc" });
  });

  it("only adds Content-Type when the request has a body (batchUpdate POST)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, {}));

    await docsFetch("/doc-1", { access_token: "t" });
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    await docsFetch("/doc-1:batchUpdate", { access_token: "t" }, { method: "POST", body: JSON.stringify({ requests: [] }) });
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(docsFetch("/doc-1", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error (not silently swallowed) when Google returns a non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 404,
      statusText: "Not Found",
      ok: false,
      text: async () => "Not Found",
    } as Response);

    await expect(docsFetch("/doc-1", { access_token: "t" })).rejects.toThrow(/404/);
  });
});
