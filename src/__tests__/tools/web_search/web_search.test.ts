import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWebSearchTools } from "@/tools/web_search/web_search.js";

type RegisteredTool = {
  config: {
    description: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  };
  handler: (
    args: Record<string, unknown>,
    extra?: unknown,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
};

function createMockServer() {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool: vi.fn((name: string, config: RegisteredTool["config"], handler: RegisteredTool["handler"]) => {
      tools.set(name, { config, handler });
    }),
  } as unknown as McpServer;
  registerWebSearchTools(server);
  return { server, tool: tools.get("web_search")! };
}

describe("web_search tool", () => {
  const envKeys = [
    "WEB_SEARCH_PROVIDER",
    "SERPER_API_KEY",
    "TAVILY_API_KEY",
    "BRAVE_SEARCH_API_KEY",
  ] as const;
  const savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const key of envKeys) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    vi.unstubAllGlobals();
  });

  it("registers web_search with readOnlyHint=true and destructiveHint=false", () => {
    const { tool } = createMockServer();
    expect(tool).toBeDefined();
    expect(tool.config.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
  });

  it("returns clear validation error when no search API key is configured", async () => {
    const { tool } = createMockServer();
    const res = await tool.handler({ query: "giá vàng hôm nay" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0]!.text);
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.retryable).toBe(false);
    expect(body.message).toContain("SERPER_API_KEY");
  });

  it("calls Serper.dev Google Search with gl/hl/tbs and returns structured results + answerBox", async () => {
    process.env.SERPER_API_KEY = "serper-test-key";
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          answerBox: { answer: "25,400 VND" },
          organic: [
            {
              title: "Tỷ giá USD hôm nay",
              link: "https://example.vn/usd",
              snippet: "Tỷ giá bán ra 25.400 VND.",
              date: "2 giờ trước",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { tool } = createMockServer();
    const res = await tool.handler({
      query: "tỷ giá USD hôm nay",
      maxResults: 3,
      timeRange: "day",
    });

    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://google.serper.dev/search");
    expect(init.headers["X-API-KEY"]).toBe("serper-test-key");
    expect(JSON.parse(init.body)).toEqual({
      q: "tỷ giá USD hôm nay",
      num: 3,
      gl: "vn",
      hl: "vi",
      tbs: "qdr:d",
    });

    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed).toEqual({
      provider: "serper",
      query: "tỷ giá USD hôm nay",
      topic: "general",
      answer: "25,400 VND",
      results: [
        {
          title: "Tỷ giá USD hôm nay",
          url: "https://example.vn/usd",
          snippet: "Tỷ giá bán ra 25.400 VND.",
          publishedDate: "2 giờ trước",
        },
      ],
    });
  });

  it("supports Tavily when selected via WEB_SEARCH_PROVIDER=tavily", async () => {
    process.env.SERPER_API_KEY = "serper-key";
    process.env.TAVILY_API_KEY = "tvly-key";
    process.env.WEB_SEARCH_PROVIDER = "tavily";

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          answer: "AI agent news summary",
          results: [
            {
              title: "Agent News",
              url: "https://news.example.com/1",
              content: "Summary content",
              published_date: "2026-12-30",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { tool } = createMockServer();
    const res = await tool.handler({
      query: "AI agents news",
      topic: "news",
      timeRange: "week",
    });

    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.provider).toBe("tavily");
    expect(parsed.topic).toBe("news");
    expect(parsed.answer).toBe("AI agent news summary");
    expect(parsed.results[0]).toEqual({
      title: "Agent News",
      url: "https://news.example.com/1",
      snippet: "Summary content",
      publishedDate: "2026-12-30",
    });
  });

  it("supports Brave Search auto-detection when only BRAVE_SEARCH_API_KEY is set", async () => {
    process.env.BRAVE_SEARCH_API_KEY = "brave-key";

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Brave Result",
                url: "https://brave.example.com/a",
                description: "Clean snippet",
                age: "1 day ago",
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { tool } = createMockServer();
    const res = await tool.handler({
      query: "typescript 5.8 release",
      timeRange: "month",
      country: "us",
    });

    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain("https://api.search.brave.com/res/v1/web/search?");
    expect(url).toContain("freshness=pm");
    expect(url).toContain("country=US");
    expect(init.headers["X-Subscription-Token"]).toBe("brave-key");

    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.provider).toBe("brave");
    expect(parsed.results[0]).toEqual({
      title: "Brave Result",
      url: "https://brave.example.com/a",
      snippet: "Clean snippet",
      publishedDate: "1 day ago",
    });
  });

  it("marks upstream 429 as retryable=true and 401 as retryable=false", async () => {
    process.env.SERPER_API_KEY = "serper-key";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const { tool } = createMockServer();
    const res429 = await tool.handler({ query: "test 429" });
    expect(res429.isError).toBe(true);
    expect(JSON.parse(res429.content[0]!.text).retryable).toBe(true);

    const res401 = await tool.handler({ query: "test 401" });
    expect(res401.isError).toBe(true);
    expect(JSON.parse(res401.content[0]!.text).retryable).toBe(false);
  });
});
