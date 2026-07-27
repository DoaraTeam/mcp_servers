import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface PythonRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

const MAX_OUTPUT_CHARS = 10_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;

// Windows thường cài Python dưới tên "python" (python.org installer), không
// phải "python3" (mặc định phổ biến trên Linux/macOS) — cho override qua env
// thay vì hardcode 1 tên duy nhất, tự phá trên máy dùng tên khác. Đã xác nhận
// THẬT trên máy dev: "python3" trên Windows là App Execution Alias của
// Microsoft Store (chỉ in ra lời mời cài đặt, KHÔNG chạy code gì cả) —
// "python" mới là bản cài thật. Đọc trong hàm (không phải hằng module-level)
// để đổi được lúc test mà không cần restart process.
function resolvePythonExecutable(): string {
  return process.env.PYTHON_EXECUTABLE || "python3";
}

// CHẶN THEO BLOCKLIST VĂN BẢN — KHÔNG PHẢI SANDBOX THẬT, DỄ LÁCH (VD
// __import__("o"+"s"), hoặc getattr(builtins, "__import__")(...)). Chỉ chặn
// được lỗi VÔ TÌNH của code hợp lệ (tool này định vị là tính toán/xử lý dữ
// liệu thuần), KHÔNG chặn được cố ý né tránh. Chặn THẬT (network/filesystem
// ngoài temp dir) phải chờ nâng cấp sang container cách ly (--network=none),
// xem plan cách 3.
const BLOCKED_PATTERNS: RegExp[] = [
  /\bimport\s+os\b/,
  /\bimport\s+subprocess\b/,
  /\bimport\s+socket\b/,
  /\bimport\s+shutil\b/,
  /\bimport\s+sys\b/,
  /\b__import__\s*\(/,
  /\bopen\s*\(/,
  /\beval\s*\(/,
  /\bexec\s*\(/,
];

function findBlockedPattern(code: string): string | null {
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(code)) return pattern.source;
  }
  return null;
}

/**
 * Chạy 1 đoạn code Python trong thư mục tạm RIÊNG (xoá sạch sau khi xong) —
 * cách ly MỨC "cách 1" (subprocess trên host thật, KHÔNG phải container).
 * Biết trước giới hạn: KHÔNG chặn được network, KHÔNG chặn được filesystem
 * ngoài thư mục tạm nếu code cố tình dùng đường dẫn tuyệt đối (blocklist
 * import ở trên chỉ chặn code VÔ TÌNH, không chặn cố ý). Chỉ nên bật tool
 * này cho nhu cầu tính toán/xử lý dữ liệu tin tưởng được — KHÔNG phải hàng
 * rào bảo mật cho input không tin tưởng.
 *
 * `env: {PATH}` — CHỈ forward PATH (cần để tìm thấy python3), không forward
 * env khác của process mcp_server (VD MCP_AUTH_CLIENT_SECRET) vào code chạy.
 */
export async function runPythonSandboxed(code: string, timeoutMs?: number): Promise<PythonRunResult> {
  const blocked = findBlockedPattern(code);
  if (blocked) {
    throw new Error(
      `Code chứa pattern bị chặn (khớp /${blocked}/) — tool này CHỈ dành cho tính toán/xử lý dữ liệu thuần, không được truy cập file/mạng/hệ thống. Bỏ phần import/lệnh đó đi.`,
    );
  }

  const effectiveTimeout = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const dir = await mkdtemp(join(tmpdir(), "mcp-run-python-"));
  const scriptPath = join(dir, "script.py");

  try {
    await writeFile(scriptPath, code, "utf-8");

    return await new Promise<PythonRunResult>((resolve, reject) => {
      // -I: isolated mode (bỏ qua PYTHONPATH/PYTHONHOME, không thêm user
      // site-packages) — -S: không tự "import site" lúc khởi động. Cả 2 CHỈ
      // giảm bề mặt tấn công qua biến môi trường/site-packages, KHÔNG chặn
      // `import os` (blocklist ở trên lo việc đó).
      const child = spawn(resolvePythonExecutable(), ["-I", "-S", scriptPath], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "" },
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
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
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
