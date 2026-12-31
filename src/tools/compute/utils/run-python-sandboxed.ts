import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  resolveSafeTurnFilePath,
  resolveTurnHostMountPath,
  resolveWorkspaceOutputsHostMountPath,
  sanitizeTurnId,
} from "@/core/turn-artifacts.js";
import {
  collectTurnArtifactManifest,
  type TurnArtifactManifestItem,
} from "@/tools/compute/utils/turn-artifact-manifest.js";
import type {
  PtcIpcExecutor,
  PtcIpcRequest,
} from "@/tools/compute/utils/ptc-ipc-bridge.js";

export type { TurnArtifactManifestItem };

export interface PythonRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  artifacts?: TurnArtifactManifestItem[];
  ipcCallsExecuted?: number;
}

export interface PythonSandboxOptions {
  turnId?: string;
  conversationId?: string;
  image?: string;
  enableIpc?: boolean;
  onIpcCall?: PtcIpcExecutor;
}

const MAX_OUTPUT_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const PTC_DEFAULT_TIMEOUT_MS = 45_000;
const PTC_MAX_TIMEOUT_MS = 60_000;
const DEFAULT_SANDBOX_IMAGE = "mcp-python-sandbox:3.11";
const DEFAULT_SANDBOX_TIMEZONE = "Asia/Ho_Chi_Minh";
const SANDBOX_MEMORY_LIMIT = "512m";
const SANDBOX_CPU_LIMIT = "1.0";

function resolveSandboxImage(override?: string): string {
  return override?.trim() || process.env.PYTHON_SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE;
}

function resolveSandboxTimezone(): string {
  const raw =
    process.env.SANDBOX_TIMEZONE?.trim() ||
    process.env.DEFAULT_TIMEZONE?.trim() ||
    DEFAULT_SANDBOX_TIMEZONE;
  return /^[A-Za-z0-9_+\-/]{1,64}$/.test(raw) ? raw : DEFAULT_SANDBOX_TIMEZONE;
}

function buildDockerArgs(
  image: string,
  turnId?: string,
  ipcNonce?: string,
  conversationId?: string,
): string[] {
  const baseArgs = [
    "run",
    "--rm",
    "--network=none",
    "--user=1000:1000",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    `--cpus=${SANDBOX_CPU_LIMIT}`,
    `--memory=${SANDBOX_MEMORY_LIMIT}`,
    "-e",
    `TZ=${resolveSandboxTimezone()}`,
  ];
  const outputsHost = resolveWorkspaceOutputsHostMountPath(conversationId, turnId);
  const outputsMount = outputsHost
    ? ["-v", `${outputsHost}:/workspace_outputs:ro`]
    : [];

  if (turnId && ipcNonce) {
    const safeTurnId = sanitizeTurnId(turnId);
    const hostMountPath = resolveTurnHostMountPath(safeTurnId);
    return [
      ...baseArgs,
      "-i",
      "-e",
      `PTC_IPC_NONCE=${ipcNonce}`,
      "-e",
      `PTC_TURN_ID=${safeTurnId}`,
      "-v",
      `${hostMountPath}:/tmp/artifacts/${safeTurnId}:rw`,
      ...outputsMount,
      image,
      "python",
      "/opt/sandbox_sdk/_ptc_runner.py",
      `/tmp/artifacts/${safeTurnId}/run_transform.py`,
    ];
  }

  if (turnId) {
    const safeTurnId = sanitizeTurnId(turnId);
    const hostMountPath = resolveTurnHostMountPath(safeTurnId);
    return [
      ...baseArgs,
      "-e",
      `PTC_TURN_ID=${safeTurnId}`,
      "-v",
      `${hostMountPath}:/tmp/artifacts/${safeTurnId}:rw`,
      ...outputsMount,
      image,
      "python",
      `/tmp/artifacts/${safeTurnId}/run_transform.py`,
    ];
  }

  return [...baseArgs, ...outputsMount, "-i", image, "python", "-I", "-"];
}

function createIpcStdoutProcessor(params: {
  child: ChildProcessWithoutNullStreams;
  nonce: string;
  onIpcCall: PtcIpcExecutor;
  appendStdout: (chunk: string) => void;
}) {
  const reqPrefix = `@PTC_REQ:${params.nonce}:`;
  const outPrefix = `@PTC_OUT:${params.nonce}:`;
  let lineBuffer = "";
  let ipcCallsExecuted = 0;
  let ipcQueue: Promise<void> = Promise.resolve();

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(reqPrefix)) {
      const jsonText = line.slice(reqPrefix.length);
      ipcCallsExecuted += 1;
      ipcQueue = ipcQueue.then(async () => {
        try {
          const req = JSON.parse(jsonText) as PtcIpcRequest;
          const res = await params.onIpcCall(req);
          if (!params.child.stdin.destroyed) {
            params.child.stdin.write(`@PTC_RES:${params.nonce}:${JSON.stringify(res)}\n`);
          }
        } catch (err: unknown) {
          if (!params.child.stdin.destroyed) {
            const fallback = {
              id: "",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            params.child.stdin.write(`@PTC_RES:${params.nonce}:${JSON.stringify(fallback)}\n`);
          }
        }
      });
      return;
    }

    if (line.startsWith(outPrefix)) {
      try {
        const parsedChunk = JSON.parse(line.slice(outPrefix.length));
        if (typeof parsedChunk === "string") {
          params.appendStdout(parsedChunk);
          return;
        }
      } catch {
        // Fallback nếu line lỗi JSON framing
      }
    }
    if (line.length > 0) params.appendStdout(`${line}\n`);
  };

  return {
    pushData: (chunk: Buffer) => {
      lineBuffer += chunk.toString();
      let nlIdx = lineBuffer.indexOf("\n");
      while (nlIdx !== -1) {
        const oneLine = lineBuffer.slice(0, nlIdx);
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        processLine(oneLine);
        nlIdx = lineBuffer.indexOf("\n");
      }
    },
    flushRemaining: async (): Promise<number> => {
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      await ipcQueue;
      return ipcCallsExecuted;
    },
  };
}

/**
 * Chạy Python trong Docker container cách ly mạng (--network=none, --read-only).
 * Khi truyền `turnId`, mount duy nhất thư mục của turn vào `/tmp/artifacts/${turnId}`
 * để script dùng pandas/openpyxl đọc ghi .csv/.xlsx/.json an toàn.
 * Khi bật `enableIpc`, cung cấp cầu IPC read-only qua stdin/stdout vẫn giữ `--network=none`.
 */
export async function runPythonSandboxed(
  code: string,
  timeoutMs?: number,
  options?: PythonSandboxOptions,
): Promise<PythonRunResult> {
  const useIpc = Boolean(options?.enableIpc && options?.turnId && options?.onIpcCall);
  const defaultTimeout = useIpc ? PTC_DEFAULT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const timeoutCeiling = useIpc ? PTC_MAX_TIMEOUT_MS : MAX_TIMEOUT_MS;
  const effectiveTimeout = Math.min(timeoutMs ?? defaultTimeout, timeoutCeiling);
  const image = resolveSandboxImage(options?.image);
  const turnId = options?.turnId?.trim() || undefined;
  const ipcNonce = useIpc ? randomBytes(16).toString("hex") : undefined;

  if (turnId) {
    const scriptPath = resolveSafeTurnFilePath(turnId, "run_transform.py");
    await fs.promises.writeFile(scriptPath, code, { encoding: "utf8", mode: 0o600 });
  }

  const dockerArgs = buildDockerArgs(
    image,
    turnId,
    ipcNonce,
    options?.conversationId,
  );

  return await new Promise<PythonRunResult>((resolve, reject) => {
    const child = spawn("docker", dockerArgs);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const appendStdout = (text: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += text;
    };

    const ipcProcessor =
      useIpc && ipcNonce && options?.onIpcCall
        ? createIpcStdoutProcessor({
            child,
            nonce: ipcNonce,
            onIpcCall: options.onIpcCall,
            appendStdout,
          })
        : undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, effectiveTimeout);

    child.stdout.on("data", (d: Buffer) => {
      if (ipcProcessor) {
        ipcProcessor.pushData(d);
      } else {
        appendStdout(d.toString());
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += d.toString();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      void (async () => {
        const ipcCallsExecuted = ipcProcessor ? await ipcProcessor.flushRemaining() : 0;
        const baseResult: PythonRunResult = {
          stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
          stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
          exitCode,
          timedOut,
          ...(ipcCallsExecuted > 0 ? { ipcCallsExecuted } : {}),
        };
        if (!turnId || exitCode !== 0 || timedOut) {
          resolve(baseResult);
          return;
        }
        try {
          const artifacts = await collectTurnArtifactManifest(turnId);
          resolve(artifacts.length > 0 ? { ...baseResult, artifacts } : baseResult);
        } catch {
          resolve(baseResult);
        }
      })();
    });

    if (!turnId) {
      child.stdin.write(code);
      child.stdin.end();
    } else if (!useIpc) {
      child.stdin.end();
    }
  });
}
