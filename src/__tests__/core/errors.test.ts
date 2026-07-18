import { describe, it, expect, vi } from "vitest";
import {
  McpError,
  ToolExecutionError,
  ValidationError,
  AuthenticationError,
  NotFoundError,
  withErrorHandling,
  RETRYABLE_HTTP_STATUS_CODES,
} from "@/core/errors.js";

describe("error classes", () => {
  it("McpError.toResponse() returns a JSON-structured error content with retryable defaulting to false", () => {
    const err = new McpError("something broke", "MY_CODE");
    expect(err.toResponse()).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: true,
            retryable: false,
            code: "MY_CODE",
            message: "something broke",
          }),
        },
      ],
      isError: true,
    });
  });

  it("McpError.toResponse() carries retryable: true through when the 4th constructor arg is set", () => {
    const err = new McpError("upstream temporarily down", "MY_CODE", undefined, true);
    const response = err.toResponse();
    expect(JSON.parse(response.content[0].text)).toEqual({
      error: true,
      retryable: true,
      code: "MY_CODE",
      message: "upstream temporarily down",
    });
  });

  it("ToolExecutionError encodes the tool name into its code and defaults retryable to false", () => {
    const err = new ToolExecutionError("execute_read_only_query", "bad query");
    expect(err.code).toBe("TOOL_EXECUTION_ERROR:execute_read_only_query");
    expect(err.message).toBe("bad query");
    expect(err.retryable).toBe(false);
  });

  it("ToolExecutionError accepts an explicit retryable flag", () => {
    const err = new ToolExecutionError("get_database_schema", "timeout", undefined, true);
    expect(err.retryable).toBe(true);
  });

  it("ValidationError / AuthenticationError / NotFoundError use their own fixed codes and default to non-retryable", () => {
    expect(new ValidationError("x").code).toBe("VALIDATION_ERROR");
    expect(new ValidationError("x").retryable).toBe(false);
    expect(new AuthenticationError().message).toBe("Authentication failed");
    expect(new AuthenticationError().code).toBe("AUTHENTICATION_ERROR");
    expect(new AuthenticationError().retryable).toBe(false);
    expect(new NotFoundError("owner").message).toBe("owner not found");
    expect(new NotFoundError("owner").code).toBe("NOT_FOUND");
    expect(new NotFoundError("owner").retryable).toBe(false);
  });

  it("AuthenticationError accepts an explicit retryable flag (VD mcp-auth itself trả 503 tạm thời)", () => {
    const err = new AuthenticationError("HTTP 503", undefined, true);
    expect(err.retryable).toBe(true);
  });

  it("RETRYABLE_HTTP_STATUS_CODES contains exactly the classic transient set", () => {
    expect(RETRYABLE_HTTP_STATUS_CODES.has(429)).toBe(true);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(502)).toBe(true);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(503)).toBe(true);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(504)).toBe(true);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(500)).toBe(false);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(400)).toBe(false);
    expect(RETRYABLE_HTTP_STATUS_CODES.has(404)).toBe(false);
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

  it("converts a thrown McpError into its .toResponse() JSON shape", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw new AuthenticationError("chưa kết nối");
    });

    const result = await wrapped({}, {});

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: true,
      retryable: false,
      code: "AUTHENTICATION_ERROR",
      message: "chưa kết nối",
    });
  });

  it("converts a plain Error into a generic JSON error block tagged with the tool name and retryable: false", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw new Error("boom");
    });

    const result = await wrapped({}, {});

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: true,
      retryable: false,
      code: "UNKNOWN_ERROR:my_tool",
      message: "Error in my_tool: boom",
    });
  });

  it("handles non-Error throws (string/object) without crashing", async () => {
    const wrapped = withErrorHandling("my_tool", async () => {
      throw "just a string";
    });

    const result = await wrapped({}, {});

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: true,
      retryable: false,
      code: "UNKNOWN_ERROR:my_tool",
      message: "Error in my_tool: just a string",
    });
  });
});
