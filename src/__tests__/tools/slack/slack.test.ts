import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockSlackFetch = vi.hoisted(() => vi.fn());
const mockSlackUploadExternalFile = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/slack/utils/slack-client.js", () => ({
  slackFetch: mockSlackFetch,
  slackUploadExternalFile: mockSlackUploadExternalFile,
}));

import { registerSlackTools } from "@/tools/slack/slack.js";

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
    // registerSlackTools() cũng đăng ký 1 resource + 1 prompt (không liên
    // quan tới các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerResource: () => {},
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerSlackTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "xoxp-abc" });
});

describe("list_channels", () => {
  it("maps the raw channel list into a compact summary, defaulting limit to 100", async () => {
    mockSlackFetch.mockResolvedValue({
      ok: true,
      channels: [{ id: "C1", name: "general", is_private: false, is_member: true, num_members: 12, topic: { value: "welcome" } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("list_channels")!({}, EXTRA);

    expect(mockSlackFetch).toHaveBeenCalledWith(
      "/conversations.list?types=public_channel%2Cprivate_channel&limit=100",
      { access_token: "xoxp-abc" },
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      { id: "C1", name: "general", private: false, member: true, members: 12, topic: "welcome" },
    ]);
  });
});

describe("search_messages", () => {
  it("maps search matches into a compact summary", async () => {
    mockSlackFetch.mockResolvedValue({
      ok: true,
      messages: { matches: [{ ts: "123.456", username: "an", text: "hello", channel: { id: "C1", name: "general" }, permalink: "https://x" }] },
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_messages")!({ query: "hello" }, EXTRA);

    expect(mockSlackFetch).toHaveBeenCalledWith("/search.messages?query=hello&count=20", { access_token: "xoxp-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([
      { channel: "general", user: "an", text: "hello", ts: "123.456", permalink: "https://x" },
    ]);
  });

  it("returns an empty summary when there are no matches", async () => {
    mockSlackFetch.mockResolvedValue({ ok: true, messages: {} });

    const { tools } = registerAndCapture();
    const result = await tools.get("search_messages")!({ query: "nothing" }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });
});

describe("read_channel_messages", () => {
  it("maps channel history into a compact summary, defaulting limit to 20", async () => {
    mockSlackFetch.mockResolvedValue({ ok: true, messages: [{ ts: "123.456", user: "U1", text: "hi there" }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("read_channel_messages")!({ channelId: "C1" }, EXTRA);

    expect(mockSlackFetch).toHaveBeenCalledWith("/conversations.history?channel=C1&limit=20", { access_token: "xoxp-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([{ user: "U1", text: "hi there", ts: "123.456" }]);
  });
});

describe("send_message", () => {
  it("POSTs channel + text and reports back the message ts", async () => {
    mockSlackFetch.mockResolvedValue({ ok: true, ts: "123.456", channel: "C1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("send_message")!({ channelId: "C1", text: "hello" }, EXTRA);

    expect(mockSlackFetch).toHaveBeenCalledWith(
      "/chat.postMessage",
      { access_token: "xoxp-abc" },
      { method: "POST", body: JSON.stringify({ channel: "C1", text: "hello" }) },
    );
    expect(result.content[0].text).toBe("Đã gửi tin nhắn vào C1 (ts: 123.456)");
  });

  it("includes thread_ts when replying in a thread", async () => {
    mockSlackFetch.mockResolvedValue({ ok: true, ts: "789" });

    const { tools } = registerAndCapture();
    await tools.get("send_message")!({ channelId: "C1", text: "reply", threadTs: "123.456" }, EXTRA);

    expect(mockSlackFetch).toHaveBeenCalledWith(
      "/chat.postMessage",
      { access_token: "xoxp-abc" },
      { method: "POST", body: JSON.stringify({ channel: "C1", text: "reply", thread_ts: "123.456" }) },
    );
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'slack' using the caller's ownerId", async () => {
    mockSlackFetch.mockResolvedValue({ ok: true, channels: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_channels")!({}, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "slack");
  });

  it("fails cleanly (isError, no crash) when the Slack API call itself throws", async () => {
    mockSlackFetch.mockRejectedValue(new Error("Slack API trả lỗi: invalid_auth"));

    const { tools } = registerAndCapture();
    const result = await tools.get("list_channels")!({}, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("invalid_auth");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["list_channels", "search_messages", "read_channel_messages"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks send_message with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("send_message")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(configs.get("read_thread_replies")?.annotations).toEqual({ readOnlyHint: true });
    expect(configs.get("upload_artifact_file")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it("reads thread replies and uploads turn artifact files via Slack external upload", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-slack-test-"));
    const prevDir = process.env.ARTIFACTS_DIR;
    process.env.ARTIFACTS_DIR = tmpBase;
    try {
      const turnDir = path.join(tmpBase, "turn-slack-1");
      fs.mkdirSync(turnDir, { recursive: true });
      fs.writeFileSync(path.join(turnDir, "chart_1.png"), Buffer.from("PNG_BYTES"));

      mockSlackFetch.mockResolvedValueOnce({
        ok: true,
        messages: [
          { ts: "1.1", user: "U1", text: "root" },
          { ts: "1.2", user: "U2", text: "reply" },
        ],
      });
      mockSlackUploadExternalFile.mockResolvedValueOnce({ fileId: "F-123", permalink: "https://slack/F-123" });

      const { tools } = registerAndCapture();
      const threadRes = await tools.get("read_thread_replies")!({ channelId: "C1", threadTs: "1.1" }, EXTRA);
      expect(JSON.parse(threadRes.content[0].text)).toHaveLength(2);

      const upRes = await tools.get("upload_artifact_file")!(
        { channelId: "C1", turnId: "turn-slack-1", filePath: "chart_1.png", initialComment: "Biểu đồ mới" },
        EXTRA,
      );
      expect(mockSlackUploadExternalFile).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "C1", filename: "chart_1.png", contentType: "image/png" }),
      );
      expect(JSON.parse(upRes.content[0].text).fileId).toBe("F-123");
    } finally {
      if (prevDir === undefined) delete process.env.ARTIFACTS_DIR;
      else process.env.ARTIFACTS_DIR = prevDir;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
