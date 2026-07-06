import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ProviderConfig, McpServerInstance } from "@/core/types.js";

/**
 * Factory function to create an MCP server with STDIO transport
 * This is the standard transport used by AI Editors (Cursor, Windsurf) and mcp-inspector
 */
export function createStdioMcpServer(config: ProviderConfig): McpServerInstance {
  const server = new McpServer({
    name: config.name,
    version: config.version,
  });

  async function start(): Promise<void> {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    
    // IMPORTANT: For Stdio transport, we MUST use console.error for logging.
    // console.log will corrupt the JSON-RPC stream over stdout.
    console.error(`[${config.name}] MCP Server running on STDIO transport`);
  }

  return { server, start };
}
