import * as fs from "node:fs";
import * as path from "node:path";
import { ensureTurnDir } from "@/core/turn-artifacts.js";
import { inspectXlsxArtifact } from "@/tools/compute/utils/xlsx-manifest-inspector.js";

export type ArtifactKind = "csv" | "tsv" | "xlsx" | "json" | "text" | "image" | "binary";

export interface TurnArtifactManifestItem {
  filename: string;
  containerPath: string;
  sizeBytes: number;
  kind: ArtifactKind;
  sheetNames?: string[];
  rowCount?: number;
  columns?: string[];
  preview?: unknown[];
  parseWarning?: string;
}

const MAX_MANIFEST_FILES = 15;
const MAX_INSPECT_BYTES = 512 * 1024;
const SMALL_TEXT_FULL_PREVIEW_BYTES = 4 * 1024;
const DEFAULT_PREVIEW_ITEMS = 5;
const SMALL_FILE_PREVIEW_ITEMS = 25;
const MAX_LINE_PREVIEW_CHARS = 240;
const IGNORED_FILES = new Set(["run_transform.py"]);

function classifyArtifactKind(filename: string): ArtifactKind {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".csv") return "csv";
  if (ext === ".tsv") return "tsv";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".json") return "json";
  if (ext === ".png") return "image";
  if (ext === ".txt" || ext === ".md" || ext === ".log") return "text";
  // .svg / .html giữ ở nhóm binary để không đọc nội dung thô vào manifest JSON
  return "binary";
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  if (delimiter === "\t") {
    return line
      .split("\t")
      .map((cell) => cell.trim())
      .filter(Boolean);
  }
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      cols.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cols.push(current.trim());
  return cols.filter(Boolean);
}

async function inspectDelimitedOrText(
  fullPath: string,
  sizeBytes: number,
  delimiter?: "," | "\t",
): Promise<Pick<TurnArtifactManifestItem, "rowCount" | "columns" | "preview">> {
  if (sizeBytes > MAX_INSPECT_BYTES) return {};
  const raw = await fs.promises.readFile(fullPath, "utf8").catch(() => null);
  if (raw === null) return {};

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { rowCount: 0, preview: [] };

  let previewCap = DEFAULT_PREVIEW_ITEMS;
  if (sizeBytes <= SMALL_TEXT_FULL_PREVIEW_BYTES) {
    previewCap = SMALL_FILE_PREVIEW_ITEMS;
  }

  if (!delimiter) {
    return {
      rowCount: lines.length,
      preview: lines.slice(0, previewCap).map((l) => l.slice(0, MAX_LINE_PREVIEW_CHARS)),
    };
  }

  const columns = splitDelimitedLine(lines[0]!, delimiter);
  const dataLines = lines.slice(1);
  return {
    rowCount: dataLines.length,
    columns,
    preview: dataLines
      .slice(0, previewCap)
      .map((l) => l.slice(0, MAX_LINE_PREVIEW_CHARS)),
  };
}

async function inspectJsonArtifact(
  fullPath: string,
  sizeBytes: number,
): Promise<Pick<TurnArtifactManifestItem, "rowCount" | "columns" | "preview">> {
  if (sizeBytes > MAX_INSPECT_BYTES) return {};
  const raw = await fs.promises.readFile(fullPath, "utf8").catch(() => null);
  if (raw === null) return {};

  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const firstObj =
        parsed.length > 0 && parsed[0] !== null && typeof parsed[0] === "object" && !Array.isArray(parsed[0])
          ? (parsed[0] as Record<string, unknown>)
          : undefined;
      return {
        rowCount: parsed.length,
        ...(firstObj ? { columns: Object.keys(firstObj) } : {}),
        preview: parsed.slice(0, 3),
      };
    }
    if (parsed !== null && typeof parsed === "object") {
      return {
        columns: Object.keys(parsed as Record<string, unknown>),
      };
    }
  } catch {
    // Không phải JSON hợp lệ — bỏ qua phần inspect
  }
  return {};
}

async function buildManifestItem(
  turnDir: string,
  safeTurnId: string,
  filename: string,
): Promise<TurnArtifactManifestItem | null> {
  if (IGNORED_FILES.has(filename) || filename.startsWith(".")) return null;
  const fullPath = path.join(turnDir, filename);
  const stat = await fs.promises.stat(fullPath).catch(() => null);
  if (!stat?.isFile()) return null;

  const kind = classifyArtifactKind(filename);
  const base: TurnArtifactManifestItem = {
    filename,
    containerPath: `/tmp/artifacts/${safeTurnId}/${filename}`,
    sizeBytes: stat.size,
    kind,
  };

  if (kind === "csv" || kind === "tsv" || kind === "text") {
    let delimiter: "," | "\t" | undefined;
    if (kind === "csv") delimiter = ",";
    if (kind === "tsv") delimiter = "\t";
    const details = await inspectDelimitedOrText(fullPath, stat.size, delimiter);
    return { ...base, ...details };
  }
  if (kind === "xlsx") {
    const details = await inspectXlsxArtifact(fullPath, stat.size);
    return { ...base, ...details };
  }
  if (kind === "json") {
    const details = await inspectJsonArtifact(fullPath, stat.size);
    return { ...base, ...details };
  }
  return base;
}

/**
 * Quét các file kết quả trong `/tmp/artifacts/{turnId}/` sau khi sandbox Python chạy xong
 * để trả manifest cấu trúc gọn (tên file, kích thước, số dòng, cột, sample ngắn) cho LLM,
 * tránh LLM phải gọi thêm `run_python` chỉ để `os.listdir()` hoặc `head()`.
 */
export async function collectTurnArtifactManifest(
  turnId: string,
): Promise<TurnArtifactManifestItem[]> {
  const safeTurnId = path.basename(ensureTurnDir(turnId));
  const turnDir = ensureTurnDir(safeTurnId);
  const entries = await fs.promises.readdir(turnDir).catch(() => []);
  const items: TurnArtifactManifestItem[] = [];

  for (const name of entries.sort().slice(0, MAX_MANIFEST_FILES)) {
    const item = await buildManifestItem(turnDir, safeTurnId, name);
    if (item) items.push(item);
  }
  return items;
}
