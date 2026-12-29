import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockDocsFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_docs/utils/google-docs-client.js", () => ({
  docsFetch: mockDocsFetch,
}));

import { registerGoogleDocsTools } from "@/tools/google_docs/google_docs.js";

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
    // registerGoogleDocsTools() cũng đăng ký 1 prompt (không liên quan tới
    // các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerGoogleDocsTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
});

describe("get_document_content", () => {
  it("extracts plain text from the nested paragraph/textRun structure", async () => {
    mockDocsFetch.mockResolvedValue({
      title: "Notes",
      body: {
        content: [
          { paragraph: { elements: [{ textRun: { content: "Hello " } }, { textRun: { content: "world\n" } }] } },
        ],
      },
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_document_content")!({ documentId: "doc-1" }, EXTRA);

    expect(mockDocsFetch).toHaveBeenCalledWith("/doc-1", { access_token: "at-abc" });
    expect(result.content[0].text).toBe("# Notes\n\nHello world\n");
  });

  it("falls back to the documentId as heading when the doc has no title", async () => {
    mockDocsFetch.mockResolvedValue({ body: { content: [] } });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_document_content")!({ documentId: "doc-1" }, EXTRA);

    expect(result.content[0].text).toBe("# doc-1\n\n");
  });
});

describe("append_document_text", () => {
  it("sends an insertText request targeting endOfSegmentLocation", async () => {
    mockDocsFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("append_document_text")!({ documentId: "doc-1", text: "more text" }, EXTRA);

    expect(mockDocsFetch).toHaveBeenCalledWith(
      "/doc-1:batchUpdate",
      { access_token: "at-abc" },
      { method: "POST", body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text: "more text" } }] }) },
    );
    expect(result.content[0].text).toBe("Đã thêm nội dung vào cuối document");
  });
});

describe("create_document", () => {
  it("creates the document with the given title, then appends the initial text and returns the doc link", async () => {
    mockDocsFetch
      .mockResolvedValueOnce({ documentId: "new-doc-1", title: "mcp" })
      .mockResolvedValueOnce({});

    const { tools } = registerAndCapture();
    const result = await tools.get("create_document")!({ title: "mcp", text: "nội dung ban đầu" }, EXTRA);

    expect(mockDocsFetch).toHaveBeenNthCalledWith(1, "", { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({ title: "mcp" }),
    });
    expect(mockDocsFetch).toHaveBeenNthCalledWith(
      2,
      "/new-doc-1:batchUpdate",
      { access_token: "at-abc" },
      { method: "POST", body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text: "nội dung ban đầu" } }] }) },
    );
    expect(result.content[0].text).toBe('Đã tạo document "mcp": https://docs.google.com/document/d/new-doc-1/edit');
  });

  it("does not call batchUpdate when no initial text is given", async () => {
    mockDocsFetch.mockResolvedValueOnce({ documentId: "new-doc-1", title: "mcp" });

    const { tools } = registerAndCapture();
    await tools.get("create_document")!({ title: "mcp" }, EXTRA);

    expect(mockDocsFetch).toHaveBeenCalledTimes(1);
  });

  it("throws when the Docs API does not return a documentId", async () => {
    mockDocsFetch.mockResolvedValueOnce({ title: "mcp" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_document")!({ title: "mcp" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("không trả về documentId");
  });
});

describe("replace_document_text", () => {
  it("sends a replaceAllText request and reports occurrencesChanged", async () => {
    mockDocsFetch.mockResolvedValue({ replies: [{ replaceAllText: { occurrencesChanged: 3 } }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("replace_document_text")!(
      { documentId: "doc-1", searchText: "foo", replaceText: "bar" },
      EXTRA,
    );

    expect(mockDocsFetch).toHaveBeenCalledWith(
      "/doc-1:batchUpdate",
      { access_token: "at-abc" },
      {
        method: "POST",
        body: JSON.stringify({
          requests: [{ replaceAllText: { containsText: { text: "foo", matchCase: false }, replaceText: "bar" } }],
        }),
      },
    );
    expect(result.content[0].text).toBe('Đã thay thế 3 chỗ khớp với "foo"');
  });

  it("defaults occurrencesChanged to 0 when no matches were found", async () => {
    mockDocsFetch.mockResolvedValue({ replies: [{ replaceAllText: {} }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("replace_document_text")!(
      { documentId: "doc-1", searchText: "foo", replaceText: "bar" },
      EXTRA,
    );

    expect(result.content[0].text).toBe('Đã thay thế 0 chỗ khớp với "foo"');
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'google_docs' using the caller's ownerId", async () => {
    mockDocsFetch.mockResolvedValue({ body: { content: [] } });

    const { tools } = registerAndCapture();
    await tools.get("get_document_content")!({ documentId: "d" }, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "google_docs");
  });

  it("fails cleanly (isError, no crash) when the Docs API call itself throws", async () => {
    mockDocsFetch.mockRejectedValue(new Error("Google Docs API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("get_document_content")!({ documentId: "d" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks get_document_content with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("get_document_content")?.annotations).toEqual({ readOnlyHint: true });
  });

  it("marks append_document_text/create_document with destructiveHint: false and replace_document_text with destructiveHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["append_document_text", "create_document"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    }
    expect(configs.get("replace_document_text")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });
});
