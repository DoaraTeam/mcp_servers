import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";
import type { Socket } from "socket.io-client";
import { RelayOutboundTransport, MCP_RELAY_MESSAGE_EVENT } from "@/core/relay_outbound/relay-outbound-transport.js";

function createFakeSocket(): Socket {
  return new EventEmitter() as unknown as Socket;
}

describe("RelayOutboundTransport", () => {
  let socket: Socket;
  let transport: RelayOutboundTransport;

  beforeEach(async () => {
    socket = createFakeSocket();
    transport = new RelayOutboundTransport(socket);
    await transport.start();
  });

  it("forwards an incoming message to onmessage", () => {
    const onmessage = vi.fn();
    transport.onmessage = onmessage;
    const message = { jsonrpc: "2.0" as const, id: 1, method: "tools/call" };

    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, message, vi.fn());

    expect(onmessage).toHaveBeenCalledWith(message);
  });

  it("replies through the ack captured for the request id", async () => {
    const ack = vi.fn();
    const request = { jsonrpc: "2.0" as const, id: 7, method: "tools/call" };
    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, request, ack);

    const response = { jsonrpc: "2.0" as const, id: 7, result: { ok: true } };
    await transport.send(response);

    expect(ack).toHaveBeenCalledWith(response);
  });

  it("routes replies to the correct ack when 2 requests are in flight concurrently", async () => {
    const ackA = vi.fn();
    const ackB = vi.fn();
    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, { jsonrpc: "2.0" as const, id: "a", method: "x" }, ackA);
    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, { jsonrpc: "2.0" as const, id: "b", method: "x" }, ackB);

    const replyB = { jsonrpc: "2.0" as const, id: "b", result: {} };
    const replyA = { jsonrpc: "2.0" as const, id: "a", result: {} };
    await transport.send(replyB);
    await transport.send(replyA);

    expect(ackB).toHaveBeenCalledWith(replyB);
    expect(ackA).toHaveBeenCalledWith(replyA);
  });

  it("throws when sending a reply with no matching pending request", async () => {
    await expect(
      transport.send({ jsonrpc: "2.0" as const, id: 99, result: {} }),
    ).rejects.toThrow(/no pending relay request/i);
  });

  it("clears pending acks and calls onclose when the socket disconnects", async () => {
    const onclose = vi.fn();
    transport.onclose = onclose;
    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, { jsonrpc: "2.0" as const, id: 1, method: "x" }, vi.fn());

    (socket as unknown as EventEmitter).emit("disconnect");

    expect(onclose).toHaveBeenCalledTimes(1);
    await expect(
      transport.send({ jsonrpc: "2.0" as const, id: 1, result: {} }),
    ).rejects.toThrow();
  });

  it("stops listening after close()", async () => {
    const onmessage = vi.fn();
    transport.onmessage = onmessage;

    await transport.close();
    (socket as unknown as EventEmitter).emit(MCP_RELAY_MESSAGE_EVENT, { jsonrpc: "2.0" as const, id: 1, method: "x" }, vi.fn());

    expect(onmessage).not.toHaveBeenCalled();
  });
});
