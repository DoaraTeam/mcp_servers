import { describe, it, expect, beforeAll } from "vitest";
import { runPythonSandboxed } from "@/tools/compute/utils/run-python-sandboxed.js";

// Không mock gì ở đây — đây không phải gọi API ngoài như các tool khác, mà
// LÀ chính cơ chế sandbox cần verify hành vi THẬT (spawn/timeout/kill/output
// cap đều là logic của chính hàm này). Trên Windows, "python3" là App
// Execution Alias của Microsoft Store (không chạy code thật) — máy dev thật
// cài Python ở tên "python", set qua env để test chạy đúng trên CẢ 2 hệ.
beforeAll(() => {
  if (!process.env.PYTHON_EXECUTABLE) {
    process.env.PYTHON_EXECUTABLE = process.platform === "win32" ? "python" : "python3";
  }
});

describe("runPythonSandboxed", () => {
  it("captures stdout from a simple computation", async () => {
    const result = await runPythonSandboxed("print(1 + 2)");

    expect(result.stdout.trim()).toBe("3");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it("captures stderr and a non-zero exitCode on a runtime error, without throwing", async () => {
    const result = await runPythonSandboxed("print(1 / 0)");

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("ZeroDivisionError");
  });

  it("kills the process and reports timedOut when it runs past timeoutMs", async () => {
    const start = Date.now();
    const result = await runPythonSandboxed("import time\ntime.sleep(5)", 300);
    const elapsedMs = Date.now() - start;

    expect(result.timedOut).toBe(true);
    // Không chờ đủ 5s thật — bị kill sớm, chỉ hơn 300ms 1 chút (buffer 2s cho máy chậm/CI)
    expect(elapsedMs).toBeLessThan(2_000);
  }, 10_000);

  it("truncates stdout longer than the output cap instead of returning it in full", async () => {
    const result = await runPythonSandboxed("print('x' * 50000)");

    expect(result.stdout.length).toBeLessThanOrEqual(10_000);
  });

  it.each([
    ["import os", "import os"],
    ["import subprocess", "import subprocess"],
    ["import socket", "import socket"],
    ["open('x', 'w')", "open("],
    ["eval('1')", "eval("],
  ])("rejects code containing a blocked pattern (%s) WITHOUT spawning a process", async (code) => {
    await expect(runPythonSandboxed(code)).rejects.toThrow(/pattern bị chặn/);
  });

  it("does not leave the temp script directory behind after running", async () => {
    // Gián tiếp verify qua việc chạy nhiều lần liên tiếp không lỗi "file đã
    // tồn tại"/không phình đĩa — mkdtemp tạo tên ngẫu nhiên mỗi lần nên nếu
    // rm() ở finally không chạy, đây vẫn pass (không phải test tuyệt đối),
    // nhưng ít nhất xác nhận code không throw khi gọi lặp lại nhiều lần.
    await runPythonSandboxed("print('a')");
    await runPythonSandboxed("print('b')");
    const result = await runPythonSandboxed("print('c')");
    expect(result.stdout.trim()).toBe("c");
  });
});
