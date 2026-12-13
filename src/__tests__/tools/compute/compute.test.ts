import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockRunPythonSandboxed = vi.hoisted(() => vi.fn());

vi.mock("@/tools/compute/utils/run-python-sandboxed.js", () => ({
  runPythonSandboxed: mockRunPythonSandboxed,
}));

import { registerComputeTools } from "@/tools/compute/compute.js";
import type { ReadOnlyIpcDispatcher } from "@/tools/compute/utils/ptc-ipc-bridge.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

function registerAndCapture(ipcDispatcher?: ReadOnlyIpcDispatcher) {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
  } as unknown as McpServer;
  registerComputeTools(server, ipcDispatcher);
  return { tools, configs };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("run_python", () => {
  it("forwards code and timeoutMs to runPythonSandboxed and returns the result as JSON — no auth context needed (unlike every other domain)", async () => {
    mockRunPythonSandboxed.mockResolvedValue({ stdout: "3\n", stderr: "", exitCode: 0, timedOut: false });

    const { tools } = registerAndCapture();
    // "extra" (auth info) không hề được dùng — compute không có owner/credential
    // nào để lấy qua mcp-auth, khác mọi domain khác trong repo.
    const result = await tools.get("run_python")!({ code: "print(1+2)", timeoutMs: 5000 }, {});

    expect(mockRunPythonSandboxed).toHaveBeenCalledWith("print(1+2)", 5000);
    expect(JSON.parse(result.content[0].text)).toEqual({ stdout: "3\n", stderr: "", exitCode: 0, timedOut: false });
  });

  it("forwards trimmed turnId option to runPythonSandboxed when supplied", async () => {
    mockRunPythonSandboxed.mockResolvedValue({ stdout: "rows=10\n", stderr: "", exitCode: 0, timedOut: false });

    const { tools } = registerAndCapture();
    await tools.get("run_python")!({ code: "print('rows=10')", turnId: "  turn-abc  ", timeoutMs: 12000 }, {});

    expect(mockRunPythonSandboxed).toHaveBeenCalledWith("print('rows=10')", 12000, { turnId: "turn-abc" });
  });

  it("fails cleanly (isError, no crash) when runPythonSandboxed rejects — e.g. blocked pattern or spawn failure", async () => {
    mockRunPythonSandboxed.mockRejectedValue(new Error("Code chứa pattern bị chặn (khớp /\\bimport\\s+os\\b/)"));

    const { tools } = registerAndCapture();
    const result = await tools.get("run_python")!({ code: "import os" }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("pattern bị chặn");
  });

  it("forwards ownerId and allowedProviders from authInfo.extra into ipcDispatcher when enableIpc=true", async () => {
    const fakeExecutor = vi.fn();
    const fakeDispatcher = {
      createRunExecutor: vi.fn(() => fakeExecutor),
    } as unknown as ReadOnlyIpcDispatcher;
    mockRunPythonSandboxed.mockResolvedValue({
      stdout: "IPC_OK\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      ipcCallsExecuted: 1,
    });

    const { tools } = registerAndCapture(fakeDispatcher);
    await tools.get("run_python")!(
      { code: "print('IPC_OK')", turnId: "turn-ipc-2", enableIpc: true },
      { authInfo: { extra: { ownerId: "user-7", allowedProviders: ["google_drive", "sql_server"] } } },
    );

    expect(fakeDispatcher.createRunExecutor).toHaveBeenCalledWith({
      ownerId: "user-7",
      turnId: "turn-ipc-2",
      allowedProviders: ["google_drive", "sql_server"],
    });
    expect(mockRunPythonSandboxed).toHaveBeenCalledWith("print('IPC_OK')", undefined, {
      turnId: "turn-ipc-2",
      enableIpc: true,
      onIpcCall: fakeExecutor,
    });
  });

  it("rejects enableIpc=true without turnId cleanly", async () => {
    const fakeDispatcher = { createRunExecutor: vi.fn() } as unknown as ReadOnlyIpcDispatcher;
    const { tools } = registerAndCapture(fakeDispatcher);
    const result = await tools.get("run_python")!({ code: "print(1)", enableIpc: true }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("turnId");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks run_python with destructiveHint: false — isolated Docker container (--network=none --read-only, per-turn sandbox)", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("run_python")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
  });
});
