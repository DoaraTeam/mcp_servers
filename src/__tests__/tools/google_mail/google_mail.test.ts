import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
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
let tmpArtifactsDir = "";
const prevArtifactsDir = process.env.ARTIFACTS_DIR;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
  tmpArtifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mail-test-"));
  process.env.ARTIFACTS_DIR = tmpArtifactsDir;
});

afterEach(() => {
  if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
  else process.env.ARTIFACTS_DIR = prevArtifactsDir;
  if (tmpArtifactsDir) {
    fs.rmSync(tmpArtifactsDir, { recursive: true, force: true });
    tmpArtifactsDir = "";
  }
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

    for (const name of ["list_emails", "read_email", "download_email_attachment_to_artifacts"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks send_email with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("send_email")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("email attachment metadata & download_email_attachment_to_artifacts (AC-17)", () => {
  it("read_email appends attachment metadata and download_email_attachment_to_artifacts saves decoded binary bytes", async () => {
    const binaryBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff, 0xaa]);
    const b64url = binaryBytes
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    mockGmailFetch.mockResolvedValueOnce({
      id: "msg-att-1",
      payload: {
        headers: [{ name: "Subject", value: "Báo cáo T12" }],
        parts: [
          {
            mimeType: "text/plain",
            body: { data: encodeBase64Url("Đính kèm file Excel") },
          },
          {
            filename: "orders_t12.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            body: { attachmentId: "att-101", size: binaryBytes.length },
          },
        ],
      },
    });

    const { tools } = registerAndCapture();
    const readText = await tools.get("read_email")!({ messageId: "msg-att-1" }, EXTRA);
    expect(readText.content[0].text).toContain("Attachments:");
    expect(readText.content[0].text).toContain('attachmentId="att-101"');

    mockGmailFetch
      .mockResolvedValueOnce({
        id: "msg-att-1",
        payload: {
          parts: [
            {
              filename: "orders_t12.xlsx",
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              body: { attachmentId: "att-101", size: binaryBytes.length },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ size: binaryBytes.length, data: b64url });

    const dlRes = await tools.get("download_email_attachment_to_artifacts")!(
      { messageId: "msg-att-1", turnId: "turn-mail-1" },
      EXTRA,
    );
    const meta = JSON.parse(dlRes.content[0].text);
    expect(meta).toEqual({
      status: "saved_to_artifacts",
      turnId: "turn-mail-1",
      messageId: "msg-att-1",
      attachmentId: "att-101",
      filename: "orders_t12.xlsx",
      containerPath: "/tmp/artifacts/turn-mail-1/orders_t12.xlsx",
      byteSize: binaryBytes.length,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    expect(
      fs.readFileSync(path.join(tmpArtifactsDir, "turn-mail-1", "orders_t12.xlsx")),
    ).toEqual(binaryBytes);
  });

  it("rejects >10MB attachments and traversal turnId cleanly", async () => {
    mockGmailFetch.mockResolvedValueOnce({
      id: "msg-big",
      payload: {
        parts: [
          {
            filename: "huge.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            body: { attachmentId: "att-big", size: 11 * 1024 * 1024 },
          },
        ],
      },
    });

    const { tools } = registerAndCapture();
    const bigRes = await tools.get("download_email_attachment_to_artifacts")!(
      { messageId: "msg-big", attachmentId: "att-big", turnId: "turn-mail-2" },
      EXTRA,
    );
    expect(bigRes.isError).toBe(true);
    expect(bigRes.content[0].text).toContain("10MB");

    const traversalRes = await tools.get("download_email_attachment_to_artifacts")!(
      { messageId: "msg-big", attachmentId: "att-big", turnId: "../escape" },
      EXTRA,
    );
    expect(traversalRes.isError).toBe(true);
  });

  it("falls back to accent-folded filename or sole attachment when Gmail rotates attachmentId", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7");
    const b64url = pdfBytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    mockGmailFetch
      .mockResolvedValueOnce({
        id: "msg-rot-1",
        payload: {
          parts: [
            {
              filename: "11. Thủy Phước Thịnh.pdf",
              mimeType: "application/pdf",
              body: { attachmentId: "att-fresh-token", size: pdfBytes.length },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ size: pdfBytes.length, data: b64url });

    const { tools } = registerAndCapture();
    const res = await tools.get("download_email_attachment_to_artifacts")!(
      {
        messageId: "msg-rot-1",
        turnId: "turn-mail-rot",
        attachmentId: "att-stale-token",
        filename: "11. Thuy Phuoc Thinh.pdf",
      },
      EXTRA,
    );

    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.attachmentId).toBe("att-fresh-token");
    expect(parsed.filename).toBe("11._Thuy_Phuoc_Thinh.pdf");
  });

  it("throws ValidationError when email has multiple attachments and neither rotated attachmentId nor filename matches", async () => {
    mockGmailFetch.mockResolvedValueOnce({
      id: "msg-multi-att",
      payload: {
        parts: [
          { filename: "a.pdf", mimeType: "application/pdf", body: { attachmentId: "att-a", size: 100 } },
          { filename: "b.pdf", mimeType: "application/pdf", body: { attachmentId: "att-b", size: 100 } },
        ],
      },
    });

    const { tools } = registerAndCapture();
    const res = await tools.get("download_email_attachment_to_artifacts")!(
      { messageId: "msg-multi-att", turnId: "turn-mail-multi", attachmentId: "att-stale" },
      EXTRA,
    );

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("a.pdf");
  });

  it("sends multipart/mixed email with attachments, bcc, threadId, and inReplyTo", async () => {
    const turnDir = path.join(tmpArtifactsDir, "turn-send-att");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "report.csv"), "a,b\n1,2\n", "utf8");
    mockGmailFetch.mockResolvedValueOnce({ id: "sent-att-1" });

    const { tools } = registerAndCapture();
    const res = await tools.get("send_email")!(
      {
        to: "a@x.com",
        bcc: "audit@x.com",
        threadId: "thr-99",
        inReplyTo: "<msg-1@x.com>",
        subject: "Báo cáo",
        body: "Xem file đính kèm.",
        turnId: "turn-send-att",
        attachments: [{ filePath: "report.csv", filename: "bao_cao.csv" }],
      },
      EXTRA,
    );

    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("đính kèm 1 tệp");
    const [, , init] = mockGmailFetch.mock.calls[0]!;
    const reqBody = JSON.parse(String(init.body)) as { raw: string; threadId: string };
    expect(reqBody.threadId).toBe("thr-99");
    const mime = Buffer.from(reqBody.raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(mime).toContain("Bcc: audit@x.com");
    expect(mime).toContain("In-Reply-To: <msg-1@x.com>");
    expect(mime).toContain("multipart/mixed;");
    expect(mime).toContain('filename="bao_cao.csv"');
  });
});
