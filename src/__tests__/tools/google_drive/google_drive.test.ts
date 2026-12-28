import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockDriveFetch = vi.hoisted(() => vi.fn());
const mockDriveFetchText = vi.hoisted(() => vi.fn());
const mockDriveFetchBuffer = vi.hoisted(() => vi.fn());
const mockUploadTextFile = vi.hoisted(() => vi.fn());
const mockUploadBinaryFile = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_drive/utils/google-drive-client.js", () => ({
  driveFetch: mockDriveFetch,
  driveFetchText: mockDriveFetchText,
  driveFetchBuffer: mockDriveFetchBuffer,
  uploadTextFile: mockUploadTextFile,
  uploadBinaryFile: mockUploadBinaryFile,
}));

import { registerGoogleDriveTools } from "@/tools/google_drive/google_drive.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = {
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

function registerAndCapture() {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
    // registerGoogleDriveTools() cũng đăng ký 1 resource + 1 prompt (không
    // liên quan tới các test ở đây, chỉ cần no-op để hàm chạy hết được mà không throw).
    registerResource: () => {},
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerGoogleDriveTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
});

describe("list_drive_files", () => {
  it("maps the raw files response, defaulting pageSize to 20 and ordering by modifiedTime desc", async () => {
    mockDriveFetch.mockResolvedValue({ files: [{ id: "f1", name: "report.txt", mimeType: "text/plain" }] });

    const { tools } = registerAndCapture();
    const result = await tools.get("list_drive_files")!({}, EXTRA);

    const [path, config] = mockDriveFetch.mock.calls[0];
    expect(path).toContain("pageSize=20");
    expect(path).toContain("orderBy=modifiedTime+desc");
    expect(config).toEqual({ access_token: "at-abc" });
    expect(JSON.parse(result.content[0].text)).toEqual([{ id: "f1", name: "report.txt", mimeType: "text/plain" }]);
  });

  it("forwards the query param when given", async () => {
    mockDriveFetch.mockResolvedValue({ files: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_drive_files")!({ query: "name contains 'x'" }, EXTRA);

    expect(mockDriveFetch.mock.calls[0][0]).toContain("q=");
  });
});

describe("get_drive_file_content", () => {
  it("exports Google-native files (e.g. Sheets) to text/csv instead of downloading raw bytes", async () => {
    mockDriveFetch.mockResolvedValue({ name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet" });
    mockDriveFetchText.mockResolvedValue("a,b\n1,2");

    const { tools } = registerAndCapture();
    const result = await tools.get("get_drive_file_content")!({ fileId: "f1" }, EXTRA);

    expect(mockDriveFetchText).toHaveBeenCalledWith("/files/f1/export?mimeType=text%2Fcsv", { access_token: "at-abc" });
    expect(result.content[0].text).toBe("# Budget\n\na,b\n1,2");
  });

  it("downloads regular files directly via alt=media", async () => {
    mockDriveFetch.mockResolvedValue({ name: "notes.txt", mimeType: "text/plain", size: "20" });
    mockDriveFetchText.mockResolvedValue("plain text content");

    const { tools } = registerAndCapture();
    const result = await tools.get("get_drive_file_content")!({ fileId: "f2" }, EXTRA);

    expect(mockDriveFetchText).toHaveBeenCalledWith("/files/f2?alt=media", { access_token: "at-abc" });
    expect(result.content[0].text).toBe("# notes.txt\n\nplain text content");
  });

  it("skips downloading content and returns metadata + link when the file is too large", async () => {
    mockDriveFetch.mockResolvedValue({
      name: "huge.bin",
      mimeType: "application/octet-stream",
      size: String(200_000),
      webViewLink: "https://drive/huge",
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_drive_file_content")!({ fileId: "f3" }, EXTRA);

    expect(mockDriveFetchText).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("https://drive/huge");
    expect(result.content[0].text).toContain("quá lớn");
  });
});

describe("upload_text_file", () => {
  it("creates the file and reports back its name + link", async () => {
    mockUploadTextFile.mockResolvedValue({ id: "f1", name: "note.txt", webViewLink: "https://drive/f1" });

    const { tools } = registerAndCapture();
    const result = await tools.get("upload_text_file")!({ name: "note.txt", content: "hello" }, EXTRA);

    expect(mockUploadTextFile).toHaveBeenCalledWith("note.txt", "hello", { access_token: "at-abc" }, undefined);
    expect(result.content[0].text).toBe('Đã tạo file "note.txt": https://drive/f1');
  });

  it("forwards folderId when given", async () => {
    mockUploadTextFile.mockResolvedValue({ id: "f1", name: "note.txt" });

    const { tools } = registerAndCapture();
    await tools.get("upload_text_file")!({ name: "note.txt", content: "hello", folderId: "folder-1" }, EXTRA);

    expect(mockUploadTextFile).toHaveBeenCalledWith("note.txt", "hello", { access_token: "at-abc" }, "folder-1");
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'google_drive' using the caller's ownerId", async () => {
    mockDriveFetch.mockResolvedValue({ files: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_drive_files")!({}, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "google_drive");
  });

  it("fails cleanly (isError, no crash) when the Drive API call itself throws", async () => {
    mockDriveFetch.mockRejectedValue(new Error("Google Drive API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("list_drive_files")!({}, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["list_drive_files", "get_drive_file_content"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks upload_text_file with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("upload_text_file")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("download_drive_file_to_artifacts & upload_artifact_file", () => {
  let tmpBase: string;
  const prevArtifactsDir = process.env.ARTIFACTS_DIR;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-drive-artifacts-"));
    process.env.ARTIFACTS_DIR = tmpBase;
  });

  afterEach(() => {
    if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifactsDir;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("downloads binary .xlsx from Drive into /tmp/artifacts/{turnId}/", async () => {
    const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    mockDriveFetch.mockResolvedValue({
      name: "orders_2026.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    mockDriveFetchBuffer.mockResolvedValue(xlsxBytes);

    const { tools } = registerAndCapture();
    const res = await tools.get("download_drive_file_to_artifacts")!(
      { fileId: "drv-1", turnId: "turn-drive-1" },
      EXTRA,
    );
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.status).toBe("saved_to_artifacts");
    expect(parsed.containerPath).toBe("/tmp/artifacts/turn-drive-1/orders_2026.xlsx");
    expect(parsed.byteSize).toBe(4);
    expect(fs.readFileSync(path.join(tmpBase, "turn-drive-1", "orders_2026.xlsx"))).toEqual(xlsxBytes);
  });

  it("uploads error_rows.csv from turn artifacts dir to Google Drive with inferred text/csv MIME", async () => {
    const turnDir = path.join(tmpBase, "turn-drive-2");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "error_rows.csv"), "id,reason\n1,bad_date\n", "utf8");
    mockUploadBinaryFile.mockResolvedValue({ id: "drv-out-1", name: "error_rows.csv", webViewLink: "https://drive.google.com/file/d/drv-out-1" });

    const { tools } = registerAndCapture();
    const res = await tools.get("upload_artifact_file")!(
      { turnId: "turn-drive-2", filePath: "error_rows.csv", folderId: "folder-9" },
      EXTRA,
    );

    expect(mockUploadBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "error_rows.csv",
        mimeType: "text/csv",
        folderId: "folder-9",
      }),
    );
    expect(JSON.parse(res.content[0].text).id).toBe("drv-out-1");
  });

  it("forwards targetFileId to overwrite an existing Drive file while preserving original name unless overridden", async () => {
    const turnDir = path.join(tmpBase, "turn-drive-3");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "report.xlsx"), "xlsx-bytes", "utf8");
    mockUploadBinaryFile.mockResolvedValue({
      id: "drv-existing",
      name: "ATI_BOM.xlsx",
      webViewLink: "https://docs.google.com/spreadsheets/d/drv-existing/edit",
    });

    const { tools } = registerAndCapture();
    await tools.get("upload_artifact_file")!(
      { turnId: "turn-drive-3", filePath: "report.xlsx", targetFileId: "drv-existing" },
      EXTRA,
    );

    expect(mockUploadBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: undefined,
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        targetFileId: "drv-existing",
      }),
    );
  });

  it("AC-3: exposes optional workspaceOutputId in upload_artifact_file schema and errors clearly without staged filePath", async () => {
    const { tools, configs } = registerAndCapture();
    const uploadConfig = configs.get("upload_artifact_file");
    expect(uploadConfig?.inputSchema).toHaveProperty("workspaceOutputId");
    expect(uploadConfig?.inputSchema).toHaveProperty("filePath");

    const res = await tools.get("upload_artifact_file")!(
      { turnId: "turn-no-prestage", workspaceOutputId: "out-11aa" },
      EXTRA,
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("Thiếu filePath");
  });
});
