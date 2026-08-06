import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

import { withAuthContext } from "@/core/with-auth-context.js";
import { AuthenticationError } from "@/core/errors.js";

beforeEach(() => vi.clearAllMocks());

describe("withAuthContext", () => {
  it("resolves ownerId from extra.authInfo.extra and injects the fetched config into the handler", async () => {
    mockGetAuthContextByProvider.mockResolvedValue({ personal_access_token: "ghp_abc" });
    const handler = vi.fn(async (args: { repo: string }, config: { personal_access_token?: string } | undefined) => ({
      content: [{ type: "text" as const, text: `${args.repo}:${config?.personal_access_token}` }],
    }));

    const wrapped = withAuthContext<{ repo: string }, unknown, { personal_access_token?: string }>("github", handler);
    const result = await wrapped({ repo: "a/b" }, { authInfo: { extra: { ownerId: "user-1" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-1", "github");
    expect(handler).toHaveBeenCalledWith({ repo: "a/b" }, { personal_access_token: "ghp_abc" });
    expect(result).toEqual({ content: [{ type: "text", text: "a/b:ghp_abc" }] });
  });

  it("throws AuthenticationError and never calls the handler when ownerId is missing", async () => {
    const handler = vi.fn();
    const wrapped = withAuthContext("github", handler);

    await expect(wrapped({}, {})).rejects.toThrow(AuthenticationError);
    await expect(wrapped({}, { authInfo: {} })).rejects.toThrow(AuthenticationError);
    expect(handler).not.toHaveBeenCalled();
    expect(mockGetAuthContextByProvider).not.toHaveBeenCalled();
  });

  it("passes connectionConfig as undefined when mcp_auth has nothing stored for this owner", async () => {
    mockGetAuthContextByProvider.mockResolvedValue(undefined);
    const handler = vi.fn(async (_args: unknown, config: unknown) => ({ config }));

    const wrapped = withAuthContext("sql_server", handler);
    await wrapped({}, { authInfo: { extra: { ownerId: "user-2" } } });

    expect(handler).toHaveBeenCalledWith({}, undefined);
  });

  describe("MCP_EDGE_MODE", () => {
    const originalEdgeMode = process.env.MCP_EDGE_MODE;
    afterEach(() => {
      process.env.MCP_EDGE_MODE = originalEdgeMode;
    });

    it("bypasses mcp_auth entirely and calls the handler with connectionConfig undefined, even without an ownerId", async () => {
      process.env.MCP_EDGE_MODE = "true";
      const handler = vi.fn(async (args: { query: string }, config: unknown) => ({ args, config }));

      const wrapped = withAuthContext("sql_server", handler);
      const result = await wrapped({ query: "SELECT 1" }, {});

      expect(handler).toHaveBeenCalledWith({ query: "SELECT 1" }, undefined);
      expect(result).toEqual({ args: { query: "SELECT 1" }, config: undefined });
      expect(mockGetAuthContextByProvider).not.toHaveBeenCalled();
    });

    it("still requires ownerId when MCP_EDGE_MODE is not exactly the string \"true\"", async () => {
      process.env.MCP_EDGE_MODE = "false";
      const handler = vi.fn();

      const wrapped = withAuthContext("sql_server", handler);

      await expect(wrapped({}, {})).rejects.toThrow(AuthenticationError);
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
