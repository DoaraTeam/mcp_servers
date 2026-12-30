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
const mockCreateDriveFolder = vi.hoisted(() => vi.fn());
const mockMoveDriveFile = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_drive/utils/google-drive-client.js", () => ({
  driveFetch: mockDriveFetch,
  driveFetchText: mockDriveFetchText,
  driveFetchBuffer: mockDriveFetchBuffer,
  uploadTextFile: mockUploadTextFile,
  uploadBinaryFile: mockUploadBinaryFile,
  createDriveFolder: mockCreateDriveFolder,
  moveDriveFile: mockMoveDriveFile,
}));

import { registerGoogleDriveTools } from "@/tools/google_drive/google_drive.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = {
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: { destructiveWhenArgsPresent?: string[]; safeWhenArgsTrue?: string[] };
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

  it("marks safe creation tools with destructiveHint: false, move_file with destructiveHint: true, and upload_artifact_file with _meta", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("upload_text_file")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(configs.get("create_folder")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(configs.get("move_file")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(configs.get("upload_artifact_file")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(configs.get("upload_artifact_file")?._meta).toEqual({ destructiveWhenArgsPresent: ["targetFileId"] });
  });
});

function buildMinimalStoredZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, dataBuf);
    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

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
    const xlsxBytes = buildMinimalStoredZip([
      {
        name: "xl/workbook.xml",
        content: '<workbook><sheets><sheet name="BOM" sheetId="1"/><sheet name="Thong_Ke" sheetId="2"/></sheets></workbook>',
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ColA</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Val1</t></is></c></row></sheetData></worksheet>',
      },
      {
        name: "xl/media/image1.png",
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      },
    ]);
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
    expect(parsed.byteSize).toBe(xlsxBytes.length);
    expect(parsed.sheetNames).toEqual(["BOM", "Thong_Ke"]);
    expect(parsed.rowCount).toBe(1);
    expect(parsed.imageCount).toBe(1);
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

  it("converts .xlsx to Google Sheets when convertToGoogleSheet=true and rejects non-spreadsheet extensions", async () => {
    const turnDir = path.join(tmpBase, "turn-drive-conv");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "clean.xlsx"), "xlsx", "utf8");
    fs.writeFileSync(path.join(turnDir, "chart.png"), "png", "utf8");
    mockUploadBinaryFile.mockResolvedValue({ id: "gs-conv", name: "clean.xlsx", webViewLink: "https://docs.google.com/spreadsheets/d/gs-conv/edit" });

    const { tools } = registerAndCapture();
    const okRes = await tools.get("upload_artifact_file")!(
      { turnId: "turn-drive-conv", filePath: "clean.xlsx", convertToGoogleSheet: true },
      EXTRA,
    );
    expect(mockUploadBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({ targetMimeType: "application/vnd.google-apps.spreadsheet" }),
    );
    expect(JSON.parse(okRes.content[0].text).id).toBe("gs-conv");

    const badRes = await tools.get("upload_artifact_file")!(
      { turnId: "turn-drive-conv", filePath: "chart.png", convertToGoogleSheet: true },
      EXTRA,
    );
    expect(badRes.isError).toBe(true);
    expect(badRes.content[0]?.text).toContain("convertToGoogleSheet");
  });

  it("supports create_folder and move_file tools", async () => {
    mockCreateDriveFolder.mockResolvedValue({ id: "dir-9", name: "Exports" });
    mockMoveDriveFile.mockResolvedValue({ id: "f-1", name: "moved.xlsx", parents: ["dir-9"] });

    const { tools } = registerAndCapture();
    expect(JSON.parse((await tools.get("create_folder")!({ name: "Exports" }, EXTRA)).content[0].text).id).toBe("dir-9");
    expect(JSON.parse((await tools.get("move_file")!({ fileId: "f-1", targetFolderId: "dir-9" }, EXTRA)).content[0].text).parents).toEqual(["dir-9"]);
  });

  it("converts .docx to Google Docs when convertToGoogleDoc=true and rejects conflicting flags", async () => {
    const turnDir = path.join(tmpBase, "turn-drive-doc");
    fs.mkdirSync(turnDir, { recursive: true });
    fs.writeFileSync(path.join(turnDir, "report.docx"), "PK-docx", "utf8");
    mockUploadBinaryFile.mockResolvedValue({
      id: "gd-1",
      name: "report.docx",
      webViewLink: "https://docs.google.com/document/d/gd-1/edit",
    });

    const { tools } = registerAndCapture();
    const okRes = await tools.get("upload_artifact_file")!(
      { turnId: "turn-drive-doc", filePath: "report.docx", convertToGoogleDoc: true },
      EXTRA,
    );
    expect(mockUploadBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        targetMimeType: "application/vnd.google-apps.document",
      }),
    );
    expect(JSON.parse(okRes.content[0].text).id).toBe("gd-1");

    const conflictRes = await tools.get("upload_artifact_file")!(
      {
        turnId: "turn-drive-doc",
        filePath: "report.docx",
        convertToGoogleDoc: true,
        convertToGoogleSheet: true,
      },
      EXTRA,
    );
    expect(conflictRes.isError).toBe(true);
    expect(conflictRes.content[0]?.text).toContain("tối đa một trong hai cờ");
  });

  it("exports Google Doc to .pdf into artifacts and blocks incompatible format", async () => {
    const turnDir = path.join(tmpBase, "turn-drive-export");
    fs.mkdirSync(turnDir, { recursive: true });
    mockDriveFetch.mockResolvedValue({
      id: "gdoc-1",
      name: "Hop_dong_Q3",
      mimeType: "application/vnd.google-apps.document",
    });
    mockDriveFetchBuffer.mockResolvedValue(Buffer.from("%PDF-1.7 test"));

    const { tools } = registerAndCapture();
    const okRes = await tools.get("export_google_file_to_artifacts")!(
      { fileId: "gdoc-1", turnId: "turn-drive-export", format: "pdf" },
      EXTRA,
    );
    const parsed = JSON.parse(okRes.content[0].text) as {
      status: string;
      filename: string;
      mimeType: string;
    };
    expect(parsed.status).toBe("exported_to_artifacts");
    expect(parsed.filename).toBe("Hop_dong_Q3.pdf");
    expect(parsed.mimeType).toBe("application/pdf");
    expect(fs.existsSync(path.join(turnDir, "Hop_dong_Q3.pdf"))).toBe(true);

    const badRes = await tools.get("export_google_file_to_artifacts")!(
      { fileId: "gdoc-1", turnId: "turn-drive-export", format: "xlsx" },
      EXTRA,
    );
    expect(badRes.isError).toBe(true);
    expect(badRes.content[0]?.text).toContain("chỉ xuất được sang pdf hoặc docx");
  });
});
