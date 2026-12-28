import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ReadOnlyIpcDispatcher } from "@/tools/compute/utils/ptc-ipc-bridge.js";

describe("ReadOnlyIpcDispatcher", () => {
  let tmpBase: string;
  const prevArtifactsDir = process.env.ARTIFACTS_DIR;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ptc-ipc-test-"));
    process.env.ARTIFACTS_DIR = tmpBase;
  });

  afterEach(() => {
    if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifactsDir;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  function createDispatcher() {
    const readSpy = vi.fn(async (args: Record<string, unknown>, extra: { authInfo?: { extra?: Record<string, unknown> } }) => ({
      content: [{ type: "text", text: JSON.stringify({ owner: extra.authInfo?.extra?.ownerId, args }) }],
    }));
    const writeSpy = vi.fn(async () => ({ content: [{ type: "text", text: "MUTATED" }] }));

    const dispatcher = new ReadOnlyIpcDispatcher({
      google_sheets: (server: McpServer) => {
        server.registerTool("read_sheet_values", { annotations: { readOnlyHint: true } } as never, readSpy as never);
        server.registerTool("batch_update_values", { annotations: { readOnlyHint: false, destructiveHint: true } } as never, writeSpy as never);
      },
      compute: (server: McpServer) => {
        server.registerTool("run_python", { annotations: { readOnlyHint: true } } as never, readSpy as never);
      },
    });

    return { dispatcher, readSpy, writeSpy };
  }

  it("allows only readOnlyHint=true non-destructive tools and blocks write/compute tools", async () => {
    const { dispatcher, readSpy, writeSpy } = createDispatcher();
    expect(dispatcher.listAllowedTools()).toEqual(["google_sheets.read_sheet_values"]);

    const exec = dispatcher.createRunExecutor({ ownerId: "owner-42", turnId: "turn-1" });

    const okRes = await exec({ id: "r1", tool: "google_sheets.read_sheet_values", args: { range: "A1:B2" } });
    expect(okRes.ok).toBe(true);
    expect(JSON.parse(okRes.text!)).toEqual({ owner: "owner-42", args: { range: "A1:B2" } });
    expect(readSpy).toHaveBeenCalledTimes(1);

    const blockedWrite = await exec({ id: "r2", tool: "google_sheets.batch_update_values", args: {} });
    expect(blockedWrite.ok).toBe(false);
    expect(blockedWrite.error).toContain("PTC_WRITE_TOOL_OUTSIDE_SANDBOX");
    expect(blockedWrite.error).toContain("google_sheets.batch_update_values");
    expect(writeSpy).not.toHaveBeenCalled();

    const blockedAliasWrite = await exec({
      id: "r2b",
      tool: "google_sheets_batch_update_values",
      args: {},
    });
    expect(blockedAliasWrite.ok).toBe(false);
    expect(blockedAliasWrite.error).toContain("PTC_WRITE_TOOL_OUTSIDE_SANDBOX");
    expect(blockedAliasWrite.error).toContain("google_sheets.batch_update_values");

    const blockedCompute = await exec({ id: "r3", tool: "compute.run_python", args: {} });
    expect(blockedCompute.ok).toBe(false);
    expect(blockedCompute.error).toContain("PTC_FORBIDDEN_TOOL");
  });

  it("enforces MAX_IPC_CALLS_PER_RUN budget", async () => {
    const { dispatcher } = createDispatcher();
    const exec = dispatcher.createRunExecutor({ ownerId: "u1", turnId: "turn-budget" });

    for (let i = 1; i <= 20; i++) {
      const res = await exec({ id: `req-${i}`, tool: "google_sheets.read_sheet_values", args: {} });
      expect(res.ok).toBe(true);
    }

    const over = await exec({ id: "req-21", tool: "google_sheets.read_sheet_values", args: {} });
    expect(over.ok).toBe(false);
    expect(over.error).toContain("PTC_IPC_BUDGET_EXCEEDED");
  });

  it("spills oversized inline responses (>500KB) into /tmp/artifacts/{turnId}/", async () => {
    const dispatcher = new ReadOnlyIpcDispatcher({
      sql_server: (server: McpServer) => {
        server.registerTool(
          "execute_read_only_query",
          { annotations: { readOnlyHint: true } } as never,
          (async () => ({ content: [{ type: "text", text: "X".repeat(520_000) }] })) as never,
        );
      },
    });

    const exec = dispatcher.createRunExecutor({ ownerId: "u1", turnId: "turn-spill" });
    const res = await exec({ id: "big-1", tool: "sql_server.execute_read_only_query", args: { query: "SELECT 1" } });

    expect(res.ok).toBe(true);
    expect(res.text).toBeUndefined();
    expect(res.spilledToFile).toBe("/tmp/artifacts/turn-spill/ipc_res_1.txt");
    expect(fs.readFileSync(path.join(tmpBase, "turn-spill", "ipc_res_1.txt"), "utf8").length).toBe(520_000);
  });

  it("enforces allowedProviders fail-closed (AC-16): blocks outside/empty scope, allows permitted domain", async () => {
    const { dispatcher, readSpy } = createDispatcher();

    const restrictedExec = dispatcher.createRunExecutor({
      ownerId: "owner-scope",
      turnId: "turn-scope",
      allowedProviders: ["google_drive"],
    });
    const blocked = await restrictedExec({
      id: "scope-1",
      tool: "google_sheets.read_sheet_values",
      args: { range: "A1:B2" },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("PTC_FORBIDDEN_PROVIDER");
    expect(readSpy).not.toHaveBeenCalled();

    const emptyExec = dispatcher.createRunExecutor({
      ownerId: "owner-scope",
      turnId: "turn-scope",
      allowedProviders: [],
    });
    const blockedEmpty = await emptyExec({
      id: "scope-2",
      tool: "google_sheets.read_sheet_values",
      args: {},
    });
    expect(blockedEmpty.ok).toBe(false);
    expect(blockedEmpty.error).toContain("PTC_FORBIDDEN_PROVIDER");
    expect(readSpy).not.toHaveBeenCalled();

    const allowedExec = dispatcher.createRunExecutor({
      ownerId: "owner-scope",
      turnId: "turn-scope",
      allowedProviders: ["google_sheets"],
    });
    const allowed = await allowedExec({
      id: "scope-3",
      tool: "google_sheets.read_sheet_values",
      args: { range: "A1:B2" },
    });
    expect(allowed.ok).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(1);
    const passedExtra = readSpy.mock.calls[0]![1];
    expect(passedExtra.authInfo?.extra).toEqual({
      ownerId: "owner-scope",
      allowedProviders: ["google_sheets"],
    });
  });
});
