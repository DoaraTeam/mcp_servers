import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockGmailFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_mail/utils/google-mail-client.js", async () => {
  const actual = await vi.importActual<typeof import("@/tools/google_mail/utils/google-mail-client.js")>(
    "@/tools/google_mail/utils/google-mail-client.js",
  );
  return { ...actual, gmailFetch: mockGmailFetch };
});

import { registerGoogleMailTools } from "@/tools/google_mail/google_mail.js";
import { encodeBase64Url } from "@/tools/google_mail/utils/google-mail-client.js";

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
    // registerGoogleMailTools() cũng đăng ký 1 resource + 1 prompt (không
    // liên quan tới các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerResource: () => {},
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerGoogleMailTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
});

describe("list_emails", () => {
  it("lists messages then fetches metadata headers for each, mapping to a compact summary", async () => {
    mockGmailFetch
      .mockResolvedValueOnce({ messages: [{ id: "m1", threadId: "t1" }] })
      .mockResolvedValueOnce({
        id: "m1",
        snippet: "preview...",
        payload: { headers: [{ name: "From", value: "a@x.com" }, { name: "Subject", value: "Hi" }, { name: "Date", value: "today" }] },
      });

    const { tools } = registerAndCapture();
    const result = await tools.get("list_emails")!({}, EXTRA);

    expect(mockGmailFetch).toHaveBeenNthCalledWith(1, "/messages?maxResults=10", { access_token: "at-abc" });
    expect(mockGmailFetch).toHaveBeenNthCalledWith(
      2,
      "/messages/m1?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date",
      { access_token: "at-abc" },
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      { id: "m1", from: "a@x.com", subject: "Hi", date: "today", snippet: "preview..." },
    ]);
  });

  it("forwards the query and maxResults params when given", async () => {
    mockGmailFetch.mockResolvedValue({ messages: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_emails")!({ query: "is:unread", maxResults: 5 }, EXTRA);

    expect(mockGmailFetch).toHaveBeenCalledWith(expect.stringContaining("q=is%3Aunread"), expect.anything());
    expect(mockGmailFetch).toHaveBeenCalledWith(expect.stringContaining("maxResults=5"), expect.anything());
  });

  it("returns an empty summary when there are no messages", async () => {
    mockGmailFetch.mockResolvedValue({});

    const { tools } = registerAndCapture();
    const result = await tools.get("list_emails")!({}, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });
});

describe("read_email", () => {
  it("extracts headers and the plain-text body from a nested multipart payload", async () => {
    mockGmailFetch.mockResolvedValue({
      id: "m1",
      snippet: "fallback",
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "From", value: "a@x.com" },
          { name: "To", value: "b@x.com" },
          { name: "Subject", value: "Hi" },
          { name: "Date", value: "today" },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: encodeBase64Url("Hello world") } },
          { mimeType: "text/html", body: { data: encodeBase64Url("<p>Hello world</p>") } },
        ],
      },
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("read_email")!({ messageId: "m1" }, EXTRA);

    expect(mockGmailFetch).toHaveBeenCalledWith("/messages/m1?format=full", { access_token: "at-abc" });
    expect(result.content[0].text).toBe("From: a@x.com\nTo: b@x.com\nSubject: Hi\nDate: today\n\nHello world");
  });

  it("falls back to the snippet when no text body part exists", async () => {
    mockGmailFetch.mockResolvedValue({ id: "m1", snippet: "just a snippet", payload: { headers: [] } });

    const { tools } = registerAndCapture();
    const result = await tools.get("read_email")!({ messageId: "m1" }, EXTRA);

    expect(result.content[0].text).toContain("just a snippet");
  });
});

describe("send_email", () => {
  it("builds a base64url-encoded RFC 2822 message and POSTs to /messages/send", async () => {
    mockGmailFetch.mockResolvedValue({ id: "sent-1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("send_email")!({ to: "a@x.com", subject: "Hi", body: "Hello" }, EXTRA);

    const [path, config, init] = mockGmailFetch.mock.calls[0];
    expect(path).toBe("/messages/send");
    expect(config).toEqual({ access_token: "at-abc" });
    expect(init.method).toBe("POST");

    const { raw } = JSON.parse(init.body);
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
    expect(decoded).toContain("To: a@x.com");
    expect(decoded).toContain("Subject: Hi");
    expect(decoded).toContain("MIME-Version: 1.0");
    expect(result.content[0].text).toBe("Đã gửi email tới a@x.com (id: sent-1)");
  });

  it("RFC 2047-encodes a UTF-8 subject instead of writing raw non-ASCII bytes into the header", async () => {
    mockGmailFetch.mockResolvedValue({ id: "sent-utf8" });

    const subject = "Thông báo sự kiện";
    const { tools } = registerAndCapture();
    await tools.get("send_email")!({ to: "a@x.com", subject, body: "Nội dung tiếng Việt" }, EXTRA);

    const { raw } = JSON.parse(mockGmailFetch.mock.calls[0][2].body);
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
    const encodedSubject = Buffer.from(subject, "utf8").toString("base64");

    expect(decoded).toContain(`Subject: =?UTF-8?B?${encodedSubject}?=`);
    expect(decoded).not.toContain(`Subject: ${subject}`);
    expect(decoded).toContain("\r\n\r\nNội dung tiếng Việt");
  });

  it("includes a Cc header when cc is provided", async () => {
    mockGmailFetch.mockResolvedValue({ id: "sent-2" });

    const { tools } = registerAndCapture();
    await tools.get("send_email")!({ to: "a@x.com", subject: "Hi", body: "Hello", cc: "c@x.com" }, EXTRA);

    const { raw } = JSON.parse(mockGmailFetch.mock.calls[0][2].body);
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
    expect(decoded).toContain("Cc: c@x.com");
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'google_mail' using the caller's ownerId", async () => {
    mockGmailFetch.mockResolvedValue({ messages: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_emails")!({}, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "google_mail");
  });

  it("fails cleanly (isError, no crash) when the Gmail API call itself throws", async () => {
    mockGmailFetch.mockRejectedValue(new Error("Gmail API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("list_emails")!({}, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["list_emails", "read_email"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks send_email with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("send_email")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });
});
