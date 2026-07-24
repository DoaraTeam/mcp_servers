import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockNotionFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/notion/utils/notion-client.js", () => ({
  notionFetch: mockNotionFetch,
}));

import { registerNotionTools } from "@/tools/notion/notion.js";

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
  } as unknown as McpServer;
  registerNotionTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ api_key: "secret_abc" });
});

describe("search_notion", () => {
  it("extracts pageId/title/url from search results, finding the title property regardless of its key name", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: "page-1", url: "https://notion.so/page-1", properties: { Name: { type: "title", title: [{ plain_text: "Roadmap" }] } } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "Roadmap" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(
      "/search",
      { api_key: "secret_abc" },
      { method: "POST", body: JSON.stringify({ query: "Roadmap", filter: { value: "page", property: "object" } }) },
    );
    expect(JSON.parse(result.content[0].text)).toEqual([{ pageId: "page-1", title: "Roadmap", url: "https://notion.so/page-1" }]);
  });

  it("falls back to a placeholder title when no property has type 'title'", async () => {
    mockNotionFetch.mockResolvedValue({ results: [{ id: "page-1", url: "u", properties: {} }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "x" }, EXTRA);

    expect(JSON.parse(result.content[0].text)[0].title).toBe("(không có tiêu đề)");
  });
});

describe("get_page_content", () => {
  it("returns blockId/type/text per block so update_block can target a specific block later", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: "b1", type: "heading_1", heading_1: { rich_text: [{ plain_text: "Title" }] } },
        { id: "b2", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hello " }, { plain_text: "world" }] } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_page_content")!({ pageId: "page-1" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/blocks/page-1/children?page_size=100", { api_key: "secret_abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { blockId: "b1", type: "heading_1", text: "Title" },
      { blockId: "b2", type: "paragraph", text: "Hello world" },
    ]);
  });

  it("skips block types it doesn't recognize (empty text) instead of throwing", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: "b1", type: "image", image: { file: { url: "x" } } },
        { id: "b2", type: "paragraph", paragraph: { rich_text: [{ plain_text: "kept" }] } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_page_content")!({ pageId: "page-1" }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([{ blockId: "b2", type: "paragraph", text: "kept" }]);
  });
});

describe("update_block", () => {
  it("PATCHes the block with a body keyed by the given blockType", async () => {
    mockNotionFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("update_block")!({ blockId: "b1", blockType: "heading_1", text: "New title" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/blocks/b1", { api_key: "secret_abc" }, {
      method: "PATCH",
      body: JSON.stringify({ heading_1: { rich_text: [{ type: "text", text: { content: "New title" } }] } }),
    });
    expect(result.content[0].text).toBe("Đã cập nhật nội dung block");
  });
});

describe("query_database", () => {
  it("extracts every property value (not just title) per row, keyed by the property's real name", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        {
          id: "row-1",
          url: "https://notion.so/row-1",
          properties: {
            Name: { type: "title", title: [{ plain_text: "Fix login bug" }] },
            Status: { type: "status", status: { name: "In Progress" } },
            Priority: { type: "select", select: { name: "High" } },
            Done: { type: "checkbox", checkbox: false },
            Tags: { type: "multi_select", multi_select: [{ name: "backend" }, { name: "urgent" }] },
          },
        },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("query_database")!({ databaseId: "db-1" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/databases/db-1/query", { api_key: "secret_abc" }, {
      method: "POST",
      body: JSON.stringify({ filter: undefined, page_size: 50 }),
    });
    expect(JSON.parse(result.content[0].text)).toEqual([
      {
        pageId: "row-1",
        url: "https://notion.so/row-1",
        Name: "Fix login bug",
        Status: "In Progress",
        Priority: "High",
        Done: false,
        Tags: ["backend", "urgent"],
      },
    ]);
  });

  it("forwards an explicit filter and pageSize", async () => {
    mockNotionFetch.mockResolvedValue({ results: [] });
    const filter = { property: "Status", status: { equals: "Done" } };

    const { tools } = registerAndCapture();
    await tools.get("query_database")!({ databaseId: "db-1", filter, pageSize: 10 }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/databases/db-1/query", { api_key: "secret_abc" }, {
      method: "POST",
      body: JSON.stringify({ filter, page_size: 10 }),
    });
  });

  it("falls back to the raw property object for unrecognized property types", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [{ id: "row-1", properties: { Weird: { type: "formula", formula: { string: "x" } } } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("query_database")!({ databaseId: "db-1" }, EXTRA);

    expect(JSON.parse(result.content[0].text)[0].Weird).toEqual({ type: "formula", formula: { string: "x" } });
  });
});

describe("create_page", () => {
  it("creates the page under parentPageId with title and initial text as a paragraph block", async () => {
    mockNotionFetch.mockResolvedValue({ id: "new-page-1", url: "https://notion.so/new-page-1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_page")!({ parentPageId: "parent-1", title: "Retro", text: "nội dung ban đầu" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/pages", { api_key: "secret_abc" }, {
      method: "POST",
      body: JSON.stringify({
        parent: { page_id: "parent-1" },
        properties: { title: { title: [{ text: { content: "Retro" } }] } },
        children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "nội dung ban đầu" } }] } }],
      }),
    });
    expect(result.content[0].text).toBe("Đã tạo trang \"Retro\": https://notion.so/new-page-1");
  });

  it("omits children entirely when no initial text is given", async () => {
    mockNotionFetch.mockResolvedValue({ id: "new-page-1", url: "u" });

    const { tools } = registerAndCapture();
    await tools.get("create_page")!({ parentPageId: "parent-1", title: "Retro" }, EXTRA);

    const body = JSON.parse((mockNotionFetch.mock.calls[0]![2] as { body: string }).body);
    expect(body.children).toBeUndefined();
  });
});

describe("append_page_content", () => {
  it("sends a single paragraph block via PATCH", async () => {
    mockNotionFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("append_page_content")!({ pageId: "page-1", text: "thêm dòng này" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/blocks/page-1/children", { api_key: "secret_abc" }, {
      method: "PATCH",
      body: JSON.stringify({ children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "thêm dòng này" } }] } }] }),
    });
    expect(result.content[0].text).toBe("Đã thêm nội dung vào cuối trang");
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'notion' using the caller's ownerId", async () => {
    mockNotionFetch.mockResolvedValue({ results: [] });

    const { tools } = registerAndCapture();
    await tools.get("search_notion")!({ query: "x" }, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "notion");
  });

  it("fails cleanly (isError, no crash) when the Notion API call itself throws", async () => {
    mockNotionFetch.mockRejectedValue(new Error("Notion API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "x" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks search_notion, get_page_content and query_database with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["search_notion", "get_page_content", "query_database"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks create_page/append_page_content/update_block with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    for (const name of ["create_page", "append_page_content", "update_block"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });
});
