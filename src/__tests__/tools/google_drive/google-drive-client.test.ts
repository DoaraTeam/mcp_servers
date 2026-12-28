import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createDriveFolder,
  driveFetch,
  driveFetchText,
  moveDriveFile,
  RESUMABLE_UPLOAD_THRESHOLD_BYTES,
  uploadBinaryFile,
  uploadTextFile,
} from "@/tools/google_drive/utils/google-drive-client.js";
import { AuthenticationError, ValidationError } from "@/core/errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    statusText: status === 200 ? "OK" : "Error",
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textResponse(status: number, body: string): Response {
  return {
    status,
    statusText: status === 200 ? "OK" : "Error",
    ok: status >= 200 && status < 300,
    text: async () => body,
  } as Response;
}

describe("driveFetch / driveFetchText", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Drive API with the correct base URL and Bearer auth header", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "f1", name: "report.txt" }));

    const result = await driveFetch("/files/f1", { access_token: "at-abc" });

    expect(result).toEqual({ id: "f1", name: "report.txt" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://www.googleapis.com/drive/v3/files/f1");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer at-abc" });
  });

  it("driveFetchText returns raw text instead of parsing JSON (export/alt=media aren't JSON)", async () => {
    vi.mocked(fetch).mockResolvedValue(textResponse(200, "col1,col2\nval1,val2"));

    const text = await driveFetchText("/files/f1/export?mimeType=text/csv", { access_token: "t" });
    expect(text).toBe("col1,col2\nval1,val2");
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(driveFetch("/files/f1", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws a descriptive Error (not silently swallowed) when Drive returns a non-ok status", async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 403,
      statusText: "Forbidden",
      ok: false,
      text: async () => "Forbidden",
    } as Response);

    await expect(driveFetch("/files/f1", { access_token: "t" })).rejects.toThrow(/403/);
  });
});

describe("uploadTextFile", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs a multipart/related body to the upload endpoint with metadata + content parts", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "f1", name: "note.txt", webViewLink: "https://drive/f1" }));

    const file = await uploadTextFile("note.txt", "hello", { access_token: "at-abc" });

    expect(file).toEqual({ id: "f1", name: "note.txt", webViewLink: "https://drive/f1" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink");
    expect((init?.headers as Record<string, string>)["Content-Type"]).toMatch(/^multipart\/related; boundary=/);
    expect(init?.body).toContain('"name":"note.txt"');
    expect(init?.body).toContain("hello");
  });

  it("includes parents in the metadata part when folderId is given", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "f1", name: "note.txt" }));

    await uploadTextFile("note.txt", "hello", { access_token: "at-abc" }, "folder-1");

    expect(vi.mocked(fetch).mock.calls[0][1]?.body).toContain('"parents":["folder-1"]');
  });

  it("throws AuthenticationError when no access_token is present in config", async () => {
    await expect(uploadTextFile("note.txt", "hello", undefined)).rejects.toThrow(AuthenticationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("uploadBinaryFile", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses POST with metadata name/parents when targetFileId is absent", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "new-1", name: "out.xlsx" }));

    const file = await uploadBinaryFile({
      name: "out.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from("abc"),
      config: { access_token: "at-1" },
      folderId: "dir-1",
    });

    expect(file.id).toBe("new-1");
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    );
    expect(init?.method).toBe("POST");
    const bodyText = Buffer.from(init?.body as Uint8Array).toString("utf8");
    expect(bodyText).toContain('"name":"out.xlsx"');
    expect(bodyText).toContain('"parents":["dir-1"]');
  });

  it("uses PATCH against targetFileId and keeps existing Drive filename when name is omitted", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: "drv-old", name: "Original.xlsx" }));

    await uploadBinaryFile({
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from("updated"),
      config: { access_token: "at-1" },
      targetFileId: "drv-old",
      folderId: "ignored-on-patch",
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe(
      "https://www.googleapis.com/upload/drive/v3/files/drv-old?uploadType=multipart&fields=id,name,webViewLink",
    );
    expect(init?.method).toBe("PATCH");
    const bodyText = Buffer.from(init?.body as Uint8Array).toString("utf8");
    expect(bodyText).toContain("\r\n\r\n{}\r\n");
    expect(bodyText).not.toContain('"parents"');
  });

  it("includes targetMimeType on conversion and uses resumable upload when buffer exceeds 5MB", async () => {
    const bigBuf = Buffer.alloc(RESUMABLE_UPLOAD_THRESHOLD_BYTES + 1024, 0x41);
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        status: 200,
        statusText: "OK",
        ok: true,
        headers: new Headers({ location: "https://upload.example/session-1" }),
        text: async () => "",
      } as Response)
      .mockResolvedValueOnce(
        jsonResponse(200, { id: "gs-1", name: "BOM.xlsx", webViewLink: "https://docs.google.com/spreadsheets/d/gs-1/edit" }),
      );

    const res = await uploadBinaryFile({
      name: "BOM.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: bigBuf,
      config: { access_token: "at-1" },
      targetMimeType: "application/vnd.google-apps.spreadsheet",
    });

    expect(res.id).toBe("gs-1");
    const [initUrl, initOpts] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(initUrl)).toContain("uploadType=resumable");
    expect(String(initOpts?.body)).toContain('"mimeType":"application/vnd.google-apps.spreadsheet"');
    expect(String(vi.mocked(fetch).mock.calls[1]![0])).toBe("https://upload.example/session-1");
  });

  it("rejects targetMimeType on binary targetFileId, allows same-mime Google Sheet overwrite, and supports createDriveFolder / moveDriveFile", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        id: "f1",
        name: "raw.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    await expect(
      uploadBinaryFile({
        mimeType: "text/csv",
        buffer: Buffer.from("a,b"),
        config: { access_token: "at-1" },
        targetFileId: "f1",
        targetMimeType: "application/vnd.google-apps.spreadsheet",
      }),
    ).rejects.toThrow(ValidationError);

    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id: "gs-existing",
          name: "BOM chuẩn hóa",
          mimeType: "application/vnd.google-apps.spreadsheet",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id: "gs-existing",
          name: "BOM chuẩn hóa",
          webViewLink: "https://docs.google.com/spreadsheets/d/gs-existing/edit",
        }),
      );
    const overwrittenSheet = await uploadBinaryFile({
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from("updated-xlsx"),
      config: { access_token: "at-1" },
      targetFileId: "gs-existing",
      targetMimeType: "application/vnd.google-apps.spreadsheet",
    });
    expect(overwrittenSheet.id).toBe("gs-existing");
    const [patchUrl, patchInit] = vi.mocked(fetch).mock.calls[2]!;
    expect(String(patchUrl)).toBe(
      "https://www.googleapis.com/upload/drive/v3/files/gs-existing?uploadType=multipart&fields=id,name,webViewLink",
    );
    expect(patchInit?.method).toBe("PATCH");
    expect(Buffer.from(patchInit?.body as Uint8Array).toString("utf8")).toContain(
      '"mimeType":"application/vnd.google-apps.spreadsheet"',
    );

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { id: "dir-1", name: "Reports" }));
    expect((await createDriveFolder({ name: "Reports", config: { access_token: "at-1" } })).id).toBe("dir-1");

    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(200, { id: "f1", parents: ["old-dir"] }))
      .mockResolvedValueOnce(jsonResponse(200, { id: "f1", name: "renamed.xlsx", parents: ["dir-1"] }));
    const moved = await moveDriveFile({ fileId: "f1", targetFolderId: "dir-1", newName: "renamed.xlsx", config: { access_token: "at-1" } });
    expect(moved.parents).toEqual(["dir-1"]);
    expect(String(vi.mocked(fetch).mock.calls[5]![0])).toContain("addParents=dir-1");
    expect(String(vi.mocked(fetch).mock.calls[5]![0])).toContain("removeParents=old-dir");
  });
});
