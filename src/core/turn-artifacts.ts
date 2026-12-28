import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ValidationError } from "@/core/errors.js";

const TURN_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTAINER_ARTIFACTS_PREFIX = "/tmp/artifacts/";
const MAX_JSON_READ_BYTES = 20 * 1024 * 1024; // 20 MB ceiling for transformed matrices

export function getArtifactsBaseDir(): string {
  return path.resolve(process.env.ARTIFACTS_DIR || path.join(os.tmpdir(), "agent-artifacts"));
}

export function sanitizeTurnId(turnId: string): string {
  const trimmed = turnId?.trim() ?? "";
  if (!trimmed || !TURN_ID_REGEX.test(trimmed)) {
    throw new ValidationError(
      `turnId không hợp lệ: "${turnId}". Chỉ cho phép chữ, số, '-' và '_'.`,
    );
  }
  return trimmed;
}

export function sanitizeArtifactFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!base || base === "." || base === "..") {
    throw new ValidationError(`Tên file không hợp lệ: "${name}"`);
  }
  return base;
}

/**
 * Host path passed to `docker run -v` when mounting a turn directory into Python sandbox.
 * Supports ARTIFACTS_HOST_DIR override when mcp_server itself runs inside a container.
 */
export function resolveTurnHostMountPath(turnId: string): string {
  const safeTurnId = sanitizeTurnId(turnId);
  const localTurnDir = ensureTurnDir(safeTurnId);
  const hostBaseDir = process.env.ARTIFACTS_HOST_DIR?.trim();
  if (!hostBaseDir) return localTurnDir;
  return path.join(hostBaseDir, safeTurnId);
}

function isSafeRealDir(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveWorkspaceOutputsHostMountPath(
  conversationId?: string,
  turnId?: string,
): string | null {
  const hostBase = process.env.ARTIFACTS_HOST_DIR?.trim();
  const baseDir = getArtifactsBaseDir();
  if (conversationId && UUID_REGEX.test(conversationId.trim())) {
    const rel = path.join("_workspaces", conversationId.trim(), "outputs");
    const localDir = path.resolve(baseDir, rel);
    if (localDir.startsWith(baseDir + path.sep) && isSafeRealDir(localDir)) {
      return hostBase ? path.join(hostBase, rel) : localDir;
    }
  }
  if (turnId && TURN_ID_REGEX.test(turnId.trim())) {
    const safeTurn = turnId.trim();
    const fallbackDir = path.resolve(baseDir, safeTurn, "_workspace_outputs");
    if (fallbackDir.startsWith(baseDir + path.sep) && isSafeRealDir(fallbackDir)) {
      return hostBase ? path.join(hostBase, safeTurn, "_workspace_outputs") : fallbackDir;
    }
  }
  return null;
}

export function ensureTurnDir(turnId: string): string {
  const safeTurnId = sanitizeTurnId(turnId);
  const baseDir = getArtifactsBaseDir();
  const turnDir = path.resolve(baseDir, safeTurnId);
  if (!turnDir.startsWith(baseDir + path.sep)) {
    throw new ValidationError(`turnDir vượt ngoài phạm vi ARTIFACTS_DIR: "${turnId}".`);
  }
  if (!fs.existsSync(turnDir)) {
    fs.mkdirSync(turnDir, { recursive: true });
  }
  return turnDir;
}

export function resolveSafeTurnFilePath(turnId: string, filenameOrPath: string): string {
  const safeTurnId = sanitizeTurnId(turnId);
  const baseDir = getArtifactsBaseDir();
  const turnDir = ensureTurnDir(safeTurnId);
  const raw = filenameOrPath?.trim() ?? "";

  if (!raw || raw.includes("\0") || raw.includes("..")) {
    throw new ValidationError(`Đường dẫn file không hợp lệ: "${filenameOrPath}".`);
  }

  const normalized = raw.replace(/\\/g, "/");
  let candidate: string;
  if (normalized.startsWith(CONTAINER_ARTIFACTS_PREFIX)) {
    const subPath = normalized.slice(CONTAINER_ARTIFACTS_PREFIX.length);
    const expectedPrefix = `${safeTurnId}/`;
    if (!subPath.startsWith(expectedPrefix)) {
      throw new ValidationError(
        `Không được truy cập file ngoài thư mục của turn "${safeTurnId}".`,
      );
    }
    candidate = path.resolve(baseDir, subPath);
  } else if (path.isAbsolute(raw)) {
    candidate = path.resolve(raw);
  } else {
    candidate = path.resolve(turnDir, raw);
  }

  if (!candidate.startsWith(turnDir + path.sep)) {
    throw new ValidationError(
      `Phát hiện Path Traversal ngoài thư mục turn "${safeTurnId}": "${filenameOrPath}".`,
    );
  }
  return candidate;
}

export async function readTurnJsonFile<T = unknown>(
  turnId: string,
  filenameOrPath: string,
): Promise<T> {
  const safePath = resolveSafeTurnFilePath(turnId, filenameOrPath);
  const stats = await fs.promises.stat(safePath).catch(() => {
    throw new ValidationError(`Không tìm thấy file trong thư mục turn: "${filenameOrPath}".`);
  });
  if (stats.size > MAX_JSON_READ_BYTES) {
    throw new ValidationError(`File "${filenameOrPath}" vượt quá giới hạn đọc (${MAX_JSON_READ_BYTES} bytes).`);
  }
  const raw = await fs.promises.readFile(safePath, "utf8");
  return JSON.parse(raw) as T;
}
