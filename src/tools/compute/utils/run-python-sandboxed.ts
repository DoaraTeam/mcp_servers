import { spawn } from "node:child_process";

export interface PythonRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

const MAX_OUTPUT_CHARS = 10_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;

/**
 * Chạy 1 đoạn code Python trong Docker container (Alpine) — cách ly MỨC CAO.
 * Không cần blocklist (import os/sys) vì container chạy không có mạng (--network=none)
 * và bị giới hạn RAM/CPU, không share file system với máy host.
 */
export async function runPythonSandboxed(code: string, timeoutMs?: number): Promise<PythonRunResult> {
  const effectiveTimeout = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

  return await new Promise<PythonRunResult>((resolve, reject) => {
    // Gọi docker thay vì python trực tiếp. `-i` để nhận stdin, `--rm` để tự xoá.
    const child = spawn("docker", [
      "run",
      "--rm",
      "-i",
      "--network=none",
      "--memory=256m",
      "python:3.12-alpine",
      "python",
      "-I",
      "-S",
      "-" // Đọc code từ stdin
    ]);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL"); // Kill tiến trình docker client cục bộ
    }, effectiveTimeout);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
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
      resolve({
        stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
        stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
        exitCode,
        timedOut,
      });
    });

    // Đẩy code vào stdin rồi đóng để Python bắt đầu chạy
    child.stdin.write(code);
    child.stdin.end();
  });
}

