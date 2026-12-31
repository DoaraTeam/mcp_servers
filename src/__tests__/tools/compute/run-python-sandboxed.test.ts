import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSpawn = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: mockSpawn,
}));

import { runPythonSandboxed } from "@/tools/compute/utils/run-python-sandboxed.js";

function createFakeChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write: vi.fn(), end: vi.fn() };
  proc.kill = vi.fn();
  return proc;
}

describe("runPythonSandboxed (Docker production sandbox)", () => {
  let tmpBase: string;
  const prevArtifactsDir = process.env.ARTIFACTS_DIR;
  const prevHostDir = process.env.ARTIFACTS_HOST_DIR;
  const prevSandboxTz = process.env.SANDBOX_TIMEZONE;
  const prevDefaultTz = process.env.DEFAULT_TIMEZONE;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-compute-test-"));
    process.env.ARTIFACTS_DIR = tmpBase;
    delete process.env.ARTIFACTS_HOST_DIR;
    delete process.env.SANDBOX_TIMEZONE;
    delete process.env.DEFAULT_TIMEZONE;
  });

  afterEach(() => {
    if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifactsDir;
    if (prevHostDir === undefined) delete process.env.ARTIFACTS_HOST_DIR;
    else process.env.ARTIFACTS_HOST_DIR = prevHostDir;
    if (prevSandboxTz === undefined) delete process.env.SANDBOX_TIMEZONE;
    else process.env.SANDBOX_TIMEZONE = prevSandboxTz;
    if (prevDefaultTz === undefined) delete process.env.DEFAULT_TIMEZONE;
    else process.env.DEFAULT_TIMEZONE = prevDefaultTz;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("mounts only ARTIFACTS_HOST_DIR/{turnId} and enforces --network=none --read-only --user=1000:1000", async () => {
    process.env.ARTIFACTS_HOST_DIR = "/host/artifacts";
    const child = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("ETL_OK\n"));
        child.emit("close", 0);
      });
      return child;
    });

    const result = await runPythonSandboxed("print('ETL_OK')", 8000, { turnId: "turn-99" });
    expect(result).toEqual({ stdout: "ETL_OK\n", stderr: "", exitCode: 0, timedOut: false });

    const [cmd, args] = mockSpawn.mock.calls[0]!;
    expect(cmd).toBe("docker");
    expect(args).toEqual([
      "run",
      "--rm",
      "--network=none",
      "--user=1000:1000",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--cpus=1.0",
      "--memory=512m",
      "-e",
      "TZ=Asia/Ho_Chi_Minh",
      "-e",
      "PTC_TURN_ID=turn-99",
      "-v",
      `${path.join("/host/artifacts", "turn-99")}:/tmp/artifacts/turn-99:rw`,
      "mcp-python-sandbox:3.11",
      "python",
      "/tmp/artifacts/turn-99/run_transform.py",
    ]);
    expect(
      fs.readFileSync(path.join(tmpBase, "turn-99", "run_transform.py"), "utf8"),
    ).toBe("print('ETL_OK')");
  });

  it("uses stdin mode without -v mount when turnId is omitted", async () => {
    const child = createFakeChild();
    mockSpawn.mockReturnValueOnce(child);

    const promise = runPythonSandboxed("print(1+2)");
    child.stdout.emit("data", Buffer.from("3\n"));
    child.emit("close", 0);

    await promise;
    const [, args] = mockSpawn.mock.calls[0]!;
    expect(args).not.toContain("-v");
    expect(args).toContain("-i");
    expect(child.stdin.write).toHaveBeenCalledWith("print(1+2)");
    expect(child.stdin.end).toHaveBeenCalledTimes(1);
  });

  it("kills container with SIGKILL and sets timedOut=true on timeout", async () => {
    const child = createFakeChild();
    child.kill.mockImplementation(() => {
      child.emit("close", null);
    });
    mockSpawn.mockReturnValueOnce(child);

    const result = await runPythonSandboxed("import time; time.sleep(10)", 30);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(result.timedOut).toBe(true);
  });

  it("rejects traversal turnId before spawning docker", async () => {
    await expect(
      runPythonSandboxed("print(1)", 5000, { turnId: "../hack" }),
    ).rejects.toThrow(/turnId không hợp lệ/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("attaches artifacts manifest for created .csv/.json files and ignores run_transform.py when exitCode === 0", async () => {
    const turnDir = path.join(tmpBase, "turn-manifest-1");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(
      path.join(turnDir, "error_rows.csv"),
      "order_id,error_reason\nDH-001,sai ngay\nDH-002,thieu gia\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(turnDir, "transformed_matrix.json"),
      JSON.stringify([
        ["DH-003", "2026-12-01"],
        ["DH-004", "2026-12-02"],
      ]),
      "utf8",
    );

    const child = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("DONE\n"));
        child.emit("close", 0);
      });
      return child;
    });

    const result = await runPythonSandboxed("print('DONE')", 5000, {
      turnId: "turn-manifest-1",
    });

    expect(result.exitCode).toBe(0);
    expect(result.artifacts).toEqual([
      {
        filename: "error_rows.csv",
        containerPath: "/tmp/artifacts/turn-manifest-1/error_rows.csv",
        sizeBytes: expect.any(Number),
        kind: "csv",
        rowCount: 2,
        columns: ["order_id", "error_reason"],
        preview: ["DH-001,sai ngay", "DH-002,thieu gia"],
      },
      {
        filename: "transformed_matrix.json",
        containerPath: "/tmp/artifacts/turn-manifest-1/transformed_matrix.json",
        sizeBytes: expect.any(Number),
        kind: "json",
        rowCount: 2,
        preview: [
          ["DH-003", "2026-12-01"],
          ["DH-004", "2026-12-02"],
        ],
      },
    ]);
  });

  it("handles Framed Stdio Read-Only IPC requests/responses while keeping stdout clean", async () => {
    const child = createFakeChild();
    const onIpcCall = vi.fn(async (req) => ({
      id: req.id,
      ok: true,
      text: JSON.stringify({ rows: [["A", 1]] }),
    }));

    mockSpawn.mockImplementationOnce((_cmd, args: string[]) => {
      const nonceEnv = args.find((a) => a.startsWith("PTC_IPC_NONCE="))!;
      const nonce = nonceEnv.split("=")[1]!;

      setImmediate(() => {
        child.stdout.emit(
          "data",
          Buffer.from(`@PTC_REQ:${nonce}:${JSON.stringify({ id: "ipc-1", tool: "google_sheets.read_sheet_values", args: { range: "A1:B2" } })}\n`),
        );
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from(`@PTC_OUT:${nonce}:${JSON.stringify("SUMMARY_OK\n")}\n`));
          child.emit("close", 0);
        });
      });
      return child;
    });

    const result = await runPythonSandboxed("print('SUMMARY_OK')", 10_000, {
      turnId: "turn-ipc-1",
      enableIpc: true,
      onIpcCall,
    });

    expect(onIpcCall).toHaveBeenCalledWith({
      id: "ipc-1",
      tool: "google_sheets.read_sheet_values",
      args: { range: "A1:B2" },
    });
    expect(child.stdin.write).toHaveBeenCalledWith(expect.stringContaining("@PTC_RES:"));
    expect(result.stdout).toBe("SUMMARY_OK\n");
    expect(result.ipcCallsExecuted).toBe(1);
    const [, spawnArgs] = mockSpawn.mock.calls[0]!;
    expect(spawnArgs).toContain("--network=none");
    expect(spawnArgs).toContain("/opt/sandbox_sdk/_ptc_runner.py");
    expect(spawnArgs).toContain("PTC_TURN_ID=turn-ipc-1");
  });

  it("uses 45s default timeout when enableIpc=true and inspects .xlsx/.tsv output artifacts", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const ipcChild = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => {
        ipcChild.emit("close", 0);
      });
      return ipcChild;
    });

    await runPythonSandboxed("print('ok')", undefined, {
      turnId: "turn-timeout-ipc",
      enableIpc: true,
      onIpcCall: vi.fn(async (req) => ({ id: req.id, ok: true, text: "{}" })),
    });
    expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 45_000)).toBe(true);
    setTimeoutSpy.mockRestore();

    const turnDir = path.join(tmpBase, "turn-xlsx-tsv");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "metrics.tsv"), "sku\tqty\nA1\t10\n", "utf8");

    const entries: Record<string, string> = {
      "xl/workbook.xml": '<workbook><sheets><sheet name="Summary" sheetId="1"/></sheets></workbook>',
      "xl/sharedStrings.xml": "<sst><si><t>code</t></si><si><t>total</t></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row r="2"><c t="inlineStr"><is><t>ORD-9</t></is></c><c><v>99</v></c></row></sheetData></worksheet>',
    };
    const localChunks: Buffer[] = [];
    const cdChunks: Buffer[] = [];
    let offset = 0;
    for (const [name, content] of Object.entries(entries)) {
      const nameBuf = Buffer.from(name, "utf8");
      const rawBuf = Buffer.from(content, "utf8");
      const comp = zlib.deflateRawSync(rawBuf);
      const lh = Buffer.alloc(30 + nameBuf.length);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(comp.length, 18);
      lh.writeUInt32LE(rawBuf.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(lh, 30);
      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(comp.length, 20);
      cd.writeUInt32LE(rawBuf.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      nameBuf.copy(cd, 46);
      localChunks.push(lh, comp);
      cdChunks.push(cd);
      offset += lh.length + comp.length;
    }
    const cdBuf = Buffer.concat(cdChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(3, 8);
    eocd.writeUInt16LE(3, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    fs.writeFileSync(path.join(turnDir, "report.xlsx"), Buffer.concat([...localChunks, cdBuf, eocd]));

    const xlsxChild = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => xlsxChild.emit("close", 0));
      return xlsxChild;
    });

    const out = await runPythonSandboxed("print('DONE')", 5000, { turnId: "turn-xlsx-tsv" });
    expect(out.artifacts).toEqual([
      {
        filename: "metrics.tsv",
        containerPath: "/tmp/artifacts/turn-xlsx-tsv/metrics.tsv",
        sizeBytes: expect.any(Number),
        kind: "tsv",
        rowCount: 1,
        columns: ["sku", "qty"],
        preview: ["A1\t10"],
      },
      {
        filename: "report.xlsx",
        containerPath: "/tmp/artifacts/turn-xlsx-tsv/report.xlsx",
        sizeBytes: expect.any(Number),
        kind: "xlsx",
        sheetNames: ["Summary"],
        rowCount: 1,
        columns: ["code", "total"],
        preview: [["ORD-9", "99"]],
      },
    ]);
  });

  it("AC-4: mounts conversation outputs read-only at /workspace_outputs:ro when conversationId exists", async () => {
    const convId = "11111111-1111-4111-8111-111111111111";
    const outputsDir = path.join(tmpBase, "_workspaces", convId, "outputs");
    fs.mkdirSync(outputsDir, { recursive: true });
    process.env.ARTIFACTS_HOST_DIR = "/host/artifacts";

    const child = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => child.emit("close", 0));
      return child;
    });

    await runPythonSandboxed("print('OK')", 5000, {
      turnId: "turn-ro-mount",
      conversationId: convId,
    });

    const spawnArgs = mockSpawn.mock.calls[0]?.[1] as string[];
    const expectedOutputsMount = `${path.join("/host/artifacts", "_workspaces", convId, "outputs")}:/workspace_outputs:ro`;
    const expectedTurnMount = `${path.join("/host/artifacts", "turn-ro-mount")}:/tmp/artifacts/turn-ro-mount:rw`;
    expect(spawnArgs).toContain(expectedOutputsMount);
    expect(spawnArgs).toContain(expectedTurnMount);
  });

  it("respects custom SANDBOX_TIMEZONE when configured", async () => {
    process.env.SANDBOX_TIMEZONE = "Asia/Tokyo";
    const child = createFakeChild();
    mockSpawn.mockImplementationOnce(() => {
      setImmediate(() => child.emit("close", 0));
      return child;
    });

    await runPythonSandboxed("print('OK')");
    const spawnArgs = mockSpawn.mock.calls[0]?.[1] as string[];
    expect(spawnArgs).toContain("TZ=Asia/Tokyo");
  });
});
