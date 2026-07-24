import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockGithubFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/github/utils/github-client.js", () => ({
  githubFetch: mockGithubFetch,
}));

import { registerGithubTools } from "@/tools/github/github.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

function registerAndCapture() {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
    // registerGithubTools() cũng đăng ký 1 resource + 1 prompt (không liên
    // quan tới các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerResource: () => {},
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerGithubTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "ghp_abc" });
});

describe("list_repositories", () => {
  it("maps the raw GitHub response into a compact summary, including star count", async () => {
    mockGithubFetch.mockResolvedValue([
      { full_name: "octocat/Hello-World", private: false, description: "demo", language: "TypeScript", stargazers_count: 42 },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("list_repositories")!({}, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/user/repos?per_page=50&sort=updated", { access_token: "ghp_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { repo: "octocat/Hello-World", private: false, description: "demo", language: "TypeScript", stars: 42 },
    ]);
  });
});

describe("list_commits", () => {
  it("maps commits to sha (short)/message/author/date/url, defaulting to 10 most recent", async () => {
    mockGithubFetch.mockResolvedValue([
      { sha: "abcdef1234567890", commit: { message: "fix: bug", author: { name: "octocat", date: "2026-07-20T00:00:00Z" } }, html_url: "u1" },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("list_commits")!({ repo: "a/b" }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/repos/a/b/commits?per_page=10", { access_token: "ghp_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { sha: "abcdef1", message: "fix: bug", author: "octocat", date: "2026-07-20T00:00:00Z", url: "u1" },
    ]);
  });

  it("forwards an explicit limit", async () => {
    mockGithubFetch.mockResolvedValue([]);
    const { tools } = registerAndCapture();

    await tools.get("list_commits")!({ repo: "a/b", limit: 3 }, EXTRA);
    expect(mockGithubFetch).toHaveBeenCalledWith("/repos/a/b/commits?per_page=3", { access_token: "ghp_abc" });
  });
});

describe("list_pull_requests", () => {
  it("maps PRs and derives merged from merged_at being non-null, defaulting to state=all", async () => {
    mockGithubFetch.mockResolvedValue([
      { number: 5, title: "Add feature", state: "closed", user: { login: "octocat" }, created_at: "2026-07-01T00:00:00Z", merged_at: "2026-07-02T00:00:00Z", html_url: "u" },
      { number: 6, title: "Still open", state: "open", user: { login: "octocat" }, created_at: "2026-07-03T00:00:00Z", merged_at: null, html_url: "u2" },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("list_pull_requests")!({ repo: "a/b" }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/repos/a/b/pulls?state=all&per_page=100", { access_token: "ghp_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { number: 5, title: "Add feature", state: "closed", merged: true, author: "octocat", createdAt: "2026-07-01T00:00:00Z", mergedAt: "2026-07-02T00:00:00Z" },
      { number: 6, title: "Still open", state: "open", merged: false, author: "octocat", createdAt: "2026-07-03T00:00:00Z", mergedAt: null },
    ]);
  });

  it("forwards an explicit state filter", async () => {
    mockGithubFetch.mockResolvedValue([]);
    const { tools } = registerAndCapture();

    await tools.get("list_pull_requests")!({ repo: "a/b", state: "open" }, EXTRA);
    expect(mockGithubFetch).toHaveBeenCalledWith(expect.stringContaining("state=open"), expect.anything());
  });
});

describe("close_issue", () => {
  it("PATCHes state=closed on the given issue number — GitHub REST has no real delete-issue endpoint", async () => {
    mockGithubFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("close_issue")!({ repo: "a/b", issueNumber: 7 }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith(
      "/repos/a/b/issues/7",
      { access_token: "ghp_abc" },
      { method: "PATCH", body: JSON.stringify({ state: "closed" }) },
    );
    expect(result.content[0].text).toBe("Đã đóng issue #7 trong a/b");
  });
});

describe("list_issues", () => {
  it("filters out pull requests (GitHub's issues endpoint returns both) and maps the rest", async () => {
    mockGithubFetch.mockResolvedValue([
      { number: 1, title: "Real issue", state: "open", user: { login: "octocat" }, labels: [{ name: "bug" }] },
      { number: 2, title: "Actually a PR", state: "open", user: { login: "octocat" }, labels: [], pull_request: {} },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("list_issues")!({ repo: "octocat/Hello-World" }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/repos/octocat/Hello-World/issues?state=open&per_page=50", {
      access_token: "ghp_abc",
    });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { number: 1, title: "Real issue", state: "open", author: "octocat", labels: ["bug"] },
    ]);
  });

  it("defaults to state=open when not specified, and forwards an explicit state when given", async () => {
    mockGithubFetch.mockResolvedValue([]);
    const { tools } = registerAndCapture();

    await tools.get("list_issues")!({ repo: "a/b" }, EXTRA);
    expect(mockGithubFetch).toHaveBeenCalledWith(expect.stringContaining("state=open"), expect.anything());

    await tools.get("list_issues")!({ repo: "a/b", state: "closed" }, EXTRA);
    expect(mockGithubFetch).toHaveBeenCalledWith(expect.stringContaining("state=closed"), expect.anything());
  });
});

describe("create_issue", () => {
  it("POSTs the title/body and reports back the created issue number + URL", async () => {
    mockGithubFetch.mockResolvedValue({ number: 12, html_url: "https://github.com/a/b/issues/12" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_issue")!({ repo: "a/b", title: "Follow up", body: "details" }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith(
      "/repos/a/b/issues",
      { access_token: "ghp_abc" },
      { method: "POST", body: JSON.stringify({ title: "Follow up", body: "details" }) },
    );
    expect(result.content[0].text).toBe("Đã tạo issue #12 trong a/b: https://github.com/a/b/issues/12");
  });
});

describe("add_issue_comment", () => {
  it("POSTs body to the issue's comments endpoint (works for both issues and PRs — same GitHub endpoint)", async () => {
    mockGithubFetch.mockResolvedValue({ html_url: "https://github.com/a/b/issues/7#comment-1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("add_issue_comment")!({ repo: "a/b", issueNumber: 7, body: "LGTM" }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith(
      "/repos/a/b/issues/7/comments",
      { access_token: "ghp_abc" },
      { method: "POST", body: JSON.stringify({ body: "LGTM" }) },
    );
    expect(result.content[0].text).toBe("Đã bình luận vào #7 trong a/b: https://github.com/a/b/issues/7#comment-1");
  });
});

describe("get_pull_request_files", () => {
  it("maps changed files with their unified diff patch", async () => {
    mockGithubFetch.mockResolvedValue([
      { filename: "src/a.ts", status: "modified", additions: 3, deletions: 1, changes: 4, patch: "@@ -1,1 +1,3 @@\n+x" },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("get_pull_request_files")!({ repo: "a/b", pullNumber: 9 }, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/repos/a/b/pulls/9/files?per_page=100", { access_token: "ghp_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { filename: "src/a.ts", status: "modified", additions: 3, deletions: 1, changes: 4, patch: "@@ -1,1 +1,3 @@\n+x" },
    ]);
  });

  it("substitutes a placeholder when GitHub omits patch (binary or too-large files)", async () => {
    mockGithubFetch.mockResolvedValue([
      { filename: "image.png", status: "added", additions: 0, deletions: 0, changes: 0 },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("get_pull_request_files")!({ repo: "a/b", pullNumber: 9 }, EXTRA);

    expect(JSON.parse(result.content[0].text)[0].patch).toBe("(không có diff — file binary hoặc quá lớn)");
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'github' using the caller's ownerId", async () => {
    mockGithubFetch.mockResolvedValue([]);

    const { tools } = registerAndCapture();
    await tools.get("list_repositories")!({}, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "github");
  });

  it("fails cleanly (isError, no crash) when the GitHub API call itself throws", async () => {
    mockGithubFetch.mockRejectedValue(new Error("GitHub API trả lỗi 401 Unauthorized: bad credentials"));

    const { tools } = registerAndCapture();
    const result = await tools.get("list_repositories")!({}, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["list_repositories", "list_issues", "list_commits", "list_pull_requests", "get_pull_request_files"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks create_issue/close_issue/add_issue_comment with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    for (const name of ["create_issue", "close_issue", "add_issue_comment"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });
});
