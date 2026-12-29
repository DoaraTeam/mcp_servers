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

// UUID thật (có dấu gạch ngang) — bắt buộc từ khi thêm assertValidNotionId(),
// dùng ID giả dạng "page-1" như trước sẽ tự bị chặn ngay ở validation mới.
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const BLOCK_ID_1 = "22222222-2222-4222-8222-222222222222";
const BLOCK_ID_2 = "33333333-3333-4333-8333-333333333333";
const DB_ID = "44444444-4444-4444-8444-444444444444";
const ROW_ID = "55555555-5555-4555-8555-555555555555";
const PARENT_ID = "66666666-6666-4666-8666-666666666666";
const NEW_PAGE_ID = "77777777-7777-4777-8777-777777777777";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
});

describe("search_notion", () => {
  it("searches WITHOUT an object filter (finds both page and database) and tags each result with type", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: PAGE_ID, object: "page", url: "https://notion.so/page-1", properties: { Name: { type: "title", title: [{ plain_text: "Roadmap" }] } } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "Roadmap" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(
      "/search",
      { access_token: "at-abc" },
      { method: "POST", body: JSON.stringify({ query: "Roadmap" }) },
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      { pageId: PAGE_ID, title: "Roadmap", url: "https://notion.so/page-1", type: "page" },
    ]);
  });

  it("tags database results with type: 'database' — fixes the mismatch where query_database told the model to use search_notion to find databases, but the old page-only filter made that impossible", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [{ id: DB_ID, object: "database", url: "https://notion.so/db-1", properties: { Name: { type: "title", title: [{ plain_text: "Tasks" }] } } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "Tasks" }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([
      { pageId: DB_ID, title: "Tasks", url: "https://notion.so/db-1", type: "database" },
    ]);
  });

  it("falls back to a placeholder title when no property has type 'title'", async () => {
    mockNotionFetch.mockResolvedValue({ results: [{ id: PAGE_ID, object: "page", url: "u", properties: {} }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_notion")!({ query: "x" }, EXTRA);

    expect(JSON.parse(result.content[0].text)[0].title).toBe("(không có tiêu đề)");
  });
});

describe("get_page_content", () => {
  it("returns blockId/type/text per block so update_block can target a specific block later", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: BLOCK_ID_1, type: "heading_1", heading_1: { rich_text: [{ plain_text: "Title" }] } },
        { id: BLOCK_ID_2, type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hello " }, { plain_text: "world" }] } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_page_content")!({ pageId: PAGE_ID }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(`/blocks/${PAGE_ID}/children?page_size=100`, { access_token: "at-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { blockId: BLOCK_ID_1, type: "heading_1", text: "Title" },
      { blockId: BLOCK_ID_2, type: "paragraph", text: "Hello world" },
    ]);
  });

  it("skips block types it doesn't recognize (empty text) instead of throwing", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        { id: BLOCK_ID_1, type: "image", image: { file: { url: "x" } } },
        { id: BLOCK_ID_2, type: "paragraph", paragraph: { rich_text: [{ plain_text: "kept" }] } },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_page_content")!({ pageId: PAGE_ID }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([{ blockId: BLOCK_ID_2, type: "paragraph", text: "kept" }]);
  });

  it("rejects a non-UUID pageId WITHOUT calling the Notion API — the real bug found live: model invented \"top_products\" instead of calling search_notion", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("get_page_content")!({ pageId: "top_products" }, EXTRA);

    expect(mockNotionFetch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không phải Notion ID hợp lệ");
  });
});

describe("update_block", () => {
  it("PATCHes the block with a body keyed by the given blockType", async () => {
    mockNotionFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("update_block")!({ blockId: BLOCK_ID_1, blockType: "heading_1", text: "New title" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(`/blocks/${BLOCK_ID_1}`, { access_token: "at-abc" }, {
      method: "PATCH",
      body: JSON.stringify({ heading_1: { rich_text: [{ type: "text", text: { content: "New title" } }] } }),
    });
    expect(result.content[0].text).toBe("Đã cập nhật nội dung block");
  });

  it("rejects a non-UUID blockId WITHOUT calling the Notion API", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("update_block")!({ blockId: "my-block", blockType: "paragraph", text: "x" }, EXTRA);

    expect(mockNotionFetch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không phải Notion ID hợp lệ");
  });
});

describe("query_database", () => {
  it("extracts every property value (not just title) per row, keyed by the property's real name", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [
        {
          id: ROW_ID,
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
    const result = await tools.get("query_database")!({ databaseId: DB_ID }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(`/databases/${DB_ID}/query`, { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({ filter: undefined, page_size: 50 }),
    });
    expect(JSON.parse(result.content[0].text)).toEqual([
      {
        pageId: ROW_ID,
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
    await tools.get("query_database")!({ databaseId: DB_ID, filter, pageSize: 10 }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(`/databases/${DB_ID}/query`, { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({ filter, page_size: 10 }),
    });
  });

  it("falls back to the raw property object for unrecognized property types", async () => {
    mockNotionFetch.mockResolvedValue({
      results: [{ id: ROW_ID, properties: { Weird: { type: "formula", formula: { string: "x" } } } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("query_database")!({ databaseId: DB_ID }, EXTRA);

    expect(JSON.parse(result.content[0].text)[0].Weird).toEqual({ type: "formula", formula: { string: "x" } });
  });

  it("rejects a non-UUID databaseId WITHOUT calling the Notion API", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("query_database")!({ databaseId: "top_products" }, EXTRA);

    expect(mockNotionFetch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không phải Notion ID hợp lệ");
  });
});

describe("create_page", () => {
  it("creates the page under parentPageId with title and initial text as a paragraph block", async () => {
    mockNotionFetch.mockResolvedValue({ id: NEW_PAGE_ID, url: "https://notion.so/new-page-1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_page")!({ parentPageId: PARENT_ID, title: "Retro", text: "nội dung ban đầu" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith("/pages", { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({
        parent: { page_id: PARENT_ID },
        properties: { title: { title: [{ text: { content: "Retro" } }] } },
        children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "nội dung ban đầu" } }] } }],
      }),
    });
    expect(result.content[0].text).toBe("Đã tạo trang \"Retro\": https://notion.so/new-page-1");
  });

  it("omits children entirely when no initial text is given", async () => {
    mockNotionFetch.mockResolvedValue({ id: NEW_PAGE_ID, url: "u" });

    const { tools } = registerAndCapture();
    await tools.get("create_page")!({ parentPageId: PARENT_ID, title: "Retro" }, EXTRA);

    const body = JSON.parse((mockNotionFetch.mock.calls[0]![2] as { body: string }).body);
    expect(body.children).toBeUndefined();
  });

  it("rejects a non-UUID parentPageId WITHOUT calling the Notion API — the real bug found live: prompt was 'tạo cho t 1 trang notion tổng hợp top 5 sản phẩm bán chạy', model invented parentPageId=\"top_products\" (a name that isn't even in the prompt) instead of calling search_notion first", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("create_page")!({ parentPageId: "top_products", title: "Top sản phẩm" }, EXTRA);

    expect(mockNotionFetch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không phải Notion ID hợp lệ");
    expect(result.content[0].text).toContain("search_notion");
  });
});

describe("append_page_content", () => {
  it("sends a single paragraph block via PATCH", async () => {
    mockNotionFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("append_page_content")!({ pageId: PAGE_ID, text: "thêm dòng này" }, EXTRA);

    expect(mockNotionFetch).toHaveBeenCalledWith(`/blocks/${PAGE_ID}/children`, { access_token: "at-abc" }, {
      method: "PATCH",
      body: JSON.stringify({ children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "thêm dòng này" } }] } }] }),
    });
    expect(result.content[0].text).toBe("Đã thêm nội dung vào cuối trang");
  });

  it("rejects a non-UUID pageId WITHOUT calling the Notion API", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("append_page_content")!({ pageId: "my-page", text: "x" }, EXTRA);

    expect(mockNotionFetch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không phải Notion ID hợp lệ");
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

  it("marks create/append tools with destructiveHint: false and update_block/update_database_item with destructiveHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["create_page", "append_page_content", "create_database_item"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    }
    for (const name of ["update_block", "update_database_item"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("creates and updates database items with automatic schema property mapping", async () => {
    mockNotionFetch
      .mockResolvedValueOnce({ properties: { Task: { type: "title" }, Status: { type: "status" }, Points: { type: "number" } } })
      .mockResolvedValueOnce({ id: ROW_ID, url: "https://notion.so/row-1" })
      .mockResolvedValueOnce({ parent: { database_id: DB_ID } })
      .mockResolvedValueOnce({ properties: { Status: { type: "status" } } })
      .mockResolvedValueOnce({ id: ROW_ID, url: "https://notion.so/row-1" });

    const { tools } = registerAndCapture();
    const created = await tools.get("create_database_item")!(
      { databaseId: DB_ID, properties: { Task: "Fix MCP", Status: "In Progress", Points: 3 } },
      EXTRA,
    );
    expect(JSON.parse(created.content[0].text).pageId).toBe(ROW_ID);
    const postBody = JSON.parse(String(mockNotionFetch.mock.calls[1]![2].body));
    expect(postBody.properties.Task).toEqual({ title: [{ type: "text", text: { content: "Fix MCP" } }] });
    expect(postBody.properties.Status).toEqual({ status: { name: "In Progress" } });
    expect(postBody.properties.Points).toEqual({ number: 3 });

    const updated = await tools.get("update_database_item")!(
      { pageId: ROW_ID, properties: { Status: "Done" } },
      EXTRA,
    );
    expect(JSON.parse(updated.content[0].text).pageId).toBe(ROW_ID);
  });
});
