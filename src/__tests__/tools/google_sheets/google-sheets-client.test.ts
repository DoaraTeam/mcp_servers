import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sheetsFetch } from "@/tools/google_sheets/utils/google-sheets-client.js";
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

describe("sheetsFetch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Google Sheets API with the correct base URL and Bearer auth header", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { properties: { title: "Budget" } }));

    const result = await sheetsFetch("/sheet-1", { access_token: "at-abc" });

    expect(result).toEqual({ properties: { title: "Budget" } });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://sheets.googleapis.com/v4/spreadsheets/sheet-1");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer at-abc" });
  });

  it("only adds Content-Type when the request has a body (PUT/POST)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, {}));

    await sheetsFetch("/sheet-1/values/A1", { access_token: "t" });
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    await sheetsFetch("/sheet-1/values/A1", { access_token: "t" }, { method: "PUT", body: JSON.stringify({ values: [] }) });
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(sheetsFetch("/sheet-1", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error (not silently swallowed) when Google returns a non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 403,
      statusText: "Forbidden",
      ok: false,
      text: async () => "Forbidden",
    } as Response);

    await expect(sheetsFetch("/sheet-1", { access_token: "t" })).rejects.toThrow(/403/);
  });
});
