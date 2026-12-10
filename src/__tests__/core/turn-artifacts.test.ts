import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureTurnDir,
  getArtifactsBaseDir,
  readTurnJsonFile,
  resolveSafeTurnFilePath,
  resolveTurnHostMountPath,
  sanitizeTurnId,
} from "@/core/turn-artifacts.js";

describe("turn-artifacts", () => {
  let tmpBase: string;
  const prevArtifactsDir = process.env.ARTIFACTS_DIR;
  const prevHostDir = process.env.ARTIFACTS_HOST_DIR;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-turn-artifacts-"));
    process.env.ARTIFACTS_DIR = tmpBase;
    delete process.env.ARTIFACTS_HOST_DIR;
  });

  afterEach(() => {
    if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifactsDir;
    if (prevHostDir === undefined) delete process.env.ARTIFACTS_HOST_DIR;
    else process.env.ARTIFACTS_HOST_DIR = prevHostDir;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("resolves base dir from ARTIFACTS_DIR and validates turnId characters", () => {
    expect(getArtifactsBaseDir()).toBe(path.resolve(tmpBase));
    expect(sanitizeTurnId("turn_123-abc")).toBe("turn_123-abc");
    expect(() => sanitizeTurnId("../escape")).toThrow(/turnId không hợp lệ/);
    expect(() => sanitizeTurnId("   ")).toThrow(/turnId không hợp lệ/);
  });

  it("maps ARTIFACTS_HOST_DIR for sibling Docker mounts and falls back to local turnDir", () => {
    const localMount = resolveTurnHostMountPath("turn-1");
    expect(localMount).toBe(path.join(path.resolve(tmpBase), "turn-1"));
    expect(fs.existsSync(localMount)).toBe(true);

    process.env.ARTIFACTS_HOST_DIR = "/host/shared-artifacts";
    expect(resolveTurnHostMountPath("turn-1")).toBe(
      path.join("/host/shared-artifacts", "turn-1"),
    );
  });

  it("resolves relative and /tmp/artifacts/{turnId}/ paths while blocking traversal and cross-turn access", () => {
    const turnDir = ensureTurnDir("turn-a");
    expect(resolveSafeTurnFilePath("turn-a", "orders.csv")).toBe(
      path.join(turnDir, "orders.csv"),
    );
    expect(resolveSafeTurnFilePath("turn-a", "/tmp/artifacts/turn-a/sub/out.json")).toBe(
      path.join(turnDir, "sub", "out.json"),
    );

    expect(() => resolveSafeTurnFilePath("turn-a", "../../etc/passwd")).toThrow(/không hợp lệ/);
    expect(() =>
      resolveSafeTurnFilePath("turn-a", "/tmp/artifacts/turn-b/secret.json"),
    ).toThrow(/ngoài thư mục của turn/);
  });

  it("reads valid JSON matrix files from turn dir and rejects missing files", async () => {
    const target = resolveSafeTurnFilePath("turn-json", "matrix.json");
    fs.writeFileSync(target, JSON.stringify([[1, "A"], [2, "B"]]), "utf8");

    const parsed = await readTurnJsonFile<unknown[][]>("turn-json", "matrix.json");
    expect(parsed).toEqual([[1, "A"], [2, "B"]]);

    await expect(readTurnJsonFile("turn-json", "missing.json")).rejects.toThrow(
      /Không tìm thấy file/,
    );
  });
});
