import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

const mockIo = vi.hoisted(() => vi.fn());

vi.mock("socket.io-client", () => ({
  io: mockIo,
}));

import { createRelayOutboundServer } from "@/core/relay_outbound/create-relay-outbound-server.js";
import { MCP_RELAY_MESSAGE_EVENT } from "@/core/relay_outbound/relay-outbound-transport.js";

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & { id: string };
  socket.id = "socket-1";
  return socket;
}

beforeEach(() => vi.clearAllMocks());

describe("createRelayOutboundServer", () => {
  it("connects with the given url and auth payload", async () => {
    const fakeSocket = createFakeSocket();
    mockIo.mockReturnValue(fakeSocket);

    const { start } = createRelayOutboundServer(
      { name: "mcp_agent", version: "1.0.0", url: "wss://gateway", workspaceId: "ws-1", clientSecret: "secret", deviceId: "dev-1" },
      vi.fn(),
    );
    await start();

    expect(mockIo).toHaveBeenCalledWith(
      "wss://gateway",
      expect.objectContaining({ auth: { workspaceId: "ws-1", clientSecret: "secret" } }),
    );
  });

  it("registers tools on a fresh McpServer and connects the relay transport on every connect event", async () => {
    const fakeSocket = createFakeSocket();
    mockIo.mockReturnValue(fakeSocket);
    const registerTools = vi.fn();

    const { start } = createRelayOutboundServer(
      { name: "mcp_agent", version: "1.0.0", url: "wss://gateway", workspaceId: "ws-1", clientSecret: "secret", deviceId: "dev-1" },
      registerTools,
    );
    await start();

    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(registerTools).toHaveBeenCalledTimes(1);
  });

  it("registers tools again on a fresh McpServer for each reconnect", async () => {
    const fakeSocket = createFakeSocket();
    mockIo.mockReturnValue(fakeSocket);
    const registerTools = vi.fn();

    const { start } = createRelayOutboundServer(
      { name: "mcp_agent", version: "1.0.0", url: "wss://gateway", workspaceId: "ws-1", clientSecret: "secret", deviceId: "dev-1" },
      registerTools,
    );
    await start();

    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));
    fakeSocket.emit("disconnect", "transport close");
    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(registerTools).toHaveBeenCalledTimes(2);
  });

  it("does not leak the previous transport's message listener across a reconnect (regression — duplicate processing of every message after a reconnect)", async () => {
    const fakeSocket = createFakeSocket();
    mockIo.mockReturnValue(fakeSocket);

    const { start } = createRelayOutboundServer(
      { name: "mcp_agent", version: "1.0.0", url: "wss://gateway", workspaceId: "ws-1", clientSecret: "secret", deviceId: "dev-1" },
      vi.fn(),
    );
    await start();

    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeSocket.listenerCount(MCP_RELAY_MESSAGE_EVENT)).toBe(1);

    fakeSocket.emit("disconnect", "transport close");
    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fakeSocket.listenerCount(MCP_RELAY_MESSAGE_EVENT)).toBe(1);
  });

  it("does not process an incoming message twice through a stale listener after a reconnect", async () => {
    const fakeSocket = createFakeSocket();
    mockIo.mockReturnValue(fakeSocket);
    let registerCount = 0;
    const registerTools = vi.fn((server) => {
      registerCount++;
      const label = `handler-${registerCount}`;
      server.registerTool(
        "noop",
        { description: "noop", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: label }] }),
      );
    });

    const { start } = createRelayOutboundServer(
      { name: "mcp_agent", version: "1.0.0", url: "wss://gateway", workspaceId: "ws-1", clientSecret: "secret", deviceId: "dev-1" },
      registerTools,
    );
    await start();

    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));
    fakeSocket.emit("disconnect", "transport close");
    fakeSocket.emit("connect");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const acks: unknown[] = [];
    fakeSocket.emit(
      MCP_RELAY_MESSAGE_EVENT,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "noop", arguments: {} } },
      (reply: unknown) => acks.push(reply),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Chỉ 1 phản hồi — nếu listener cũ còn sống, request sẽ được cả 2
    // McpServer xử lý song song, gây chạy trùng tool thật (VD ghi 2 lần).
    expect(acks).toHaveLength(1);
  });
});
