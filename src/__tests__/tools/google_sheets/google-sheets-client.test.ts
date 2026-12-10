import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetchSheetOverviewGrid, sheetsFetch } from "@/tools/google_sheets/utils/google-sheets-client.js";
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

  it("retries transient HTTP 429 rate-limit responses and succeeds on retry", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch)
        .mockResolvedValueOnce(jsonResponse(429, { error: "Rate Limit Exceeded" }))
        .mockResolvedValueOnce(jsonResponse(200, { properties: { title: "Recovered" } }));

      const promise = sheetsFetch("/sheet-1", { access_token: "t" });
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(result).toEqual({ properties: { title: "Recovered" } });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scans tail rows across columns A:AZ instead of truncating at :F when rowCount > 120", async () => {
    const sheetMeta = {
      properties: { sheetId: 0, title: "BigSheet", index: 0, gridProperties: { rowCount: 300, columnCount: 20 } },
    };
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(200, { properties: { title: "WB" }, sheets: [sheetMeta] }))
      .mockResolvedValueOnce(jsonResponse(200, { properties: { title: "WB" }, sheets: [{ ...sheetMeta, data: [] }] }))
      .mockResolvedValueOnce(jsonResponse(200, { values: [["R121"]] }));

    await fetchSheetOverviewGrid("ss-1", "BigSheet", { access_token: "t" });

    const tailUrl = String(vi.mocked(fetch).mock.calls[2]![0]);
    expect(decodeURIComponent(tailUrl)).toContain("values/'BigSheet'!A121:AZ300");
  });
});
