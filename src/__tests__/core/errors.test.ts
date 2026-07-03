import { describe, it, expect, vi } from "vitest";
import {
  McpError,
  ToolExecutionError,
  ValidationError,
  AuthenticationError,
  NotFoundError,
  withErrorHandling,
} from "../../core/errors.js";

describe("error classes", () => {
  it("McpError.toResponse() returns MCP-shaped error content", () => {
    const err = new McpError("something broke", "MY_CODE");
    expect(err.toResponse()).toEqual({
      content: [{ type: "text", text: "Error [MY_CODE]: something broke" }],
      isError: true,
    });
  });

  it("ToolExecutionError encodes the tool name into its code", () => {
    const err = new ToolExecutionError("execute_read_only_query", "bad query");
    expect(err.code).toBe("TOOL_EXECUTION_ERROR:execute_read_only_query");
    expect(err.message).toBe("bad query");
  });

  it("ValidationError / AuthenticationError / NotFoundError use their own fixed codes", () => {
    expect(new ValidationError("x").code).toBe("VALIDATION_ERROR");
    expect(new AuthenticationError().message).toBe("Authentication failed");
    expect(new AuthenticationError().code).toBe("AUTHENTICATION_ERROR");
    expect(new NotFoundError("owner").message).toBe("owner not found");
    expect(new NotFoundError("owner").code).toBe("NOT_FOUND");
  });
});

describe("withErrorHandling", () => {
  it("returns the handler's result unchanged on success", async () => {
    const handler = vi.fn(async (args: { x: number }) => ({ content: [{ type: "text" as const, text: String(args.x) }] }));
    const wrapped = withErrorHandling("my_tool", handler);

    const result = await wrapped({ x: 42 }, {});

    expect(result).toEqual({ content: [{ type: "text", text: "42" }] });
    expect(handler).toHaveBeenCalledWith({ x: 42 }, {});
  });

  it("converts a thrown McpError into its .toResponse() shape", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw new AuthenticationError("chưa kết nối");
    });

    const result = await wrapped({}, {});

    expect(result).toEqual({
      content: [{ type: "text", text: "Error [AUTHENTICATION_ERROR]: chưa kết nối" }],
      isError: true,
    });
  });

  it("converts a plain Error into a generic isError content block tagged with the tool name", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw new Error("boom");
    });

    const result = await wrapped({}, {});

    expect(result).toEqual({
      content: [{ type: "text", text: "Error in my_tool: boom" }],
      isError: true,
    });
  });

  it("handles non-Error throws (string/object) without crashing", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw "just a string";
    });

    const result = await wrapped({}, {});

    expect(result).toEqual({
      content: [{ type: "text", text: "Error in my_tool: just a string" }],
      isError: true,
    });
  });
});
