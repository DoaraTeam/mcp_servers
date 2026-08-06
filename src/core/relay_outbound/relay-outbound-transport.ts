import type { Socket } from "socket.io-client";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";

export const MCP_RELAY_MESSAGE_EVENT = "mcp:message";

type Ack = (message: JSONRPCMessage) => void;

export class RelayOutboundTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  sessionId?: string;

  private readonly pendingAcks = new Map<RequestId, Ack>();
  private readonly handleIncoming = (message: JSONRPCMessage, ack: Ack): void => {
    if ("id" in message && message.id !== undefined && message.id !== null) {
      this.pendingAcks.set(message.id, ack);
    }
    this.onmessage?.(message);
  };
  private readonly handleDisconnect = (): void => {
    this.pendingAcks.clear();
    this.onclose?.();
  };

  constructor(private readonly socket: Socket) {}

  async start(): Promise<void> {
    this.socket.on(MCP_RELAY_MESSAGE_EVENT, this.handleIncoming);
    this.socket.on("disconnect", this.handleDisconnect);
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const id = "id" in message ? message.id : undefined;
    const ack = id !== undefined && id !== null ? this.pendingAcks.get(id) : undefined;
    if (!ack) {
      throw new Error(`No pending relay request for message id ${String(id)}`);
    }
    this.pendingAcks.delete(id as RequestId);
    ack(message);
  }

  async close(): Promise<void> {
    this.socket.off(MCP_RELAY_MESSAGE_EVENT, this.handleIncoming);
    this.socket.off("disconnect", this.handleDisconnect);
    this.pendingAcks.clear();
  }
}
