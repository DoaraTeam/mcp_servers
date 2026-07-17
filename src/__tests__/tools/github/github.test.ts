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
  it("maps the raw GitHub response into a compact summary", async () => {
    mockGithubFetch.mockResolvedValue([
      { full_name: "octocat/Hello-World", private: false, description: "demo", language: "TypeScript" },
    ]);

    const { tools } = registerAndCapture();
    const result = await tools.get("list_repositories")!({}, EXTRA);

    expect(mockGithubFetch).toHaveBeenCalledWith("/user/repos?per_page=50&sort=updated", { access_token: "ghp_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { repo: "octocat/Hello-World", private: false, description: "demo", language: "TypeScript" },
    ]);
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

    for (const name of ["list_repositories", "list_issues"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks create_issue with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("create_issue")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });
});
