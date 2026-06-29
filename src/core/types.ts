import { ZodType } from "zod";

/**
 * Standard MCP tool response format
 */
export interface ToolResponse {
  content: Array<{
    type: "text";
    text: string;
  }>;
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Provider configuration
 */
export interface ProviderConfig {
  name: string;
  version: string;
  port?: number;
}

/**
 * MCP Server Instance Wrapper
 */
export interface McpServerInstance {
  server: McpServer;
  start: () => Promise<void>;
}

/**
 * Tool definition for type-safe tool registration
 */
export interface ToolDefinition<TInput = unknown> {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, ZodType>;
  handler: (args: TInput) => Promise<ToolResponse>;
}
