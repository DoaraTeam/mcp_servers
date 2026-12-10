import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";
import {
  createStreamableHttpApp,
  type McpProviderDescriptor,
} from "@/core/streamable_http_standard/index.js";

describe("GET /providers catalog endpoint", () => {
  const prevApiKey = process.env.MCP_SERVER_INTERNAL_API_KEY;
  let server: Server | undefined;
  let baseUrl = "";

  const sampleProviders: McpProviderDescriptor[] = [
    {
      id: "google_sheets",
      label: "Google Sheets",
      description: "Đọc và cập nhật Google Sheets.",
      authType: "oauth2",
      endpointPath: "/mcp/google_sheets",
    },
    {
      id: "compute",
      label: "Python Compute",
      description: "Docker sandbox compute.",
      authType: "system",
      endpointPath: "/mcp/compute",
    },
  ];

  beforeEach(async () => {
    process.env.MCP_SERVER_INTERNAL_API_KEY = "test-internal-key";
    const app = createStreamableHttpApp(
      { name: "mcp_agent", version: "1.0.0", port: 0 },
      { google_sheets: () => {}, compute: () => {} },
      sampleProviders,
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server!.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (prevApiKey === undefined) delete process.env.MCP_SERVER_INTERNAL_API_KEY;
    else process.env.MCP_SERVER_INTERNAL_API_KEY = prevApiKey;
  });

  it("rejects unauthorized callers without X-Internal-Api-Key", async () => {
    const res = await fetch(`${baseUrl}/providers`);
    expect(res.status).toBe(401);
  });

  it("returns provider descriptors with label, description, authType, and endpointPath", async () => {
    const res = await fetch(`${baseUrl}/providers`, {
      headers: { "X-Internal-Api-Key": "test-internal-key" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: McpProviderDescriptor[] };
    expect(body.providers).toEqual(sampleProviders);
  });
});
