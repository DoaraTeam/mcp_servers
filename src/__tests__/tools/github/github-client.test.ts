import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { githubFetch } from "../../../tools/github/utils/github-client.js";
import { AuthenticationError } from "../../../core/errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    statusText: status === 200 ? "OK" : "Error",
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe("githubFetch", () => {
  const originalPat = process.env.GITHUB_PAT;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    delete process.env.GITHUB_PAT;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalPat === undefined) delete process.env.GITHUB_PAT;
    else process.env.GITHUB_PAT = originalPat;
  });

  it("calls the GitHub REST API with the correct base URL, auth header, and required GitHub headers", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { login: "octocat" }));

    const result = await githubFetch("/user", { personal_access_token: "ghp_abc" });

    expect(result).toEqual({ login: "octocat" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://api.github.com/user");
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer ghp_abc",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    });
  });

  it("only adds Content-Type when the request has a body (POST)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, {}));

    await githubFetch("/user", { personal_access_token: "t" });
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    await githubFetch("/repos/a/b/issues", { personal_access_token: "t" }, { method: "POST", body: JSON.stringify({ title: "x" }) });
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("falls back to process.env.GITHUB_PAT when no config override is passed", async () => {
    process.env.GITHUB_PAT = "ghp_env_fallback";
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, {}));

    await githubFetch("/user", undefined);

    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({ Authorization: "Bearer ghp_env_fallback" });
  });

  it("throws AuthenticationError when neither config nor env provide a token", async () => {
    await expect(githubFetch("/user", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error (not silently swallowed) when GitHub returns a non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 404,
      statusText: "Not Found",
      ok: false,
      text: async () => "Not Found",
    } as Response);

    await expect(githubFetch("/repos/a/b", { personal_access_token: "t" })).rejects.toThrow(/404/);
  });
});
