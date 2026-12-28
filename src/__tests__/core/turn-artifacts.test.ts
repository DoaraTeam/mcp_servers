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
  resolveWorkspaceOutputsHostMountPath,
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

  it("AC-4/AC-7: resolves conversation outputs mount strictly by UUID, rejects symlinks, and supports host fallback", () => {
    const convId = "11111111-1111-4111-8111-111111111111";
    const convOutputs = path.join(tmpBase, "_workspaces", convId, "outputs");
    fs.mkdirSync(convOutputs, { recursive: true });

    expect(resolveWorkspaceOutputsHostMountPath(convId, "turn-1")).toBe(
      path.resolve(convOutputs),
    );
    process.env.ARTIFACTS_HOST_DIR = "/host/artifacts";
    expect(resolveWorkspaceOutputsHostMountPath(convId, "turn-1")).toBe(
      path.join("/host/artifacts", "_workspaces", convId, "outputs"),
    );

    delete process.env.ARTIFACTS_HOST_DIR;
    expect(resolveWorkspaceOutputsHostMountPath("../etc", "turn-missing")).toBeNull();
    expect(resolveWorkspaceOutputsHostMountPath("not-a-uuid", "turn-missing")).toBeNull();

    // Local fallback when _workspaces/{convId}/outputs does not exist locally (remote Core + local MCP)
    const fallbackDir = path.join(tmpBase, "turn-remote", "_workspace_outputs");
    fs.mkdirSync(fallbackDir, { recursive: true });
    expect(resolveWorkspaceOutputsHostMountPath(undefined, "turn-remote")).toBe(
      path.resolve(fallbackDir),
    );

    // Reject symlink outputs directory escaping sandbox
    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-outside-"));
    const convLinkId = "22222222-2222-4222-8222-222222222222";
    const linkParent = path.join(tmpBase, "_workspaces", convLinkId);
    fs.mkdirSync(linkParent, { recursive: true });
    let created = false;
    try {
      fs.symlinkSync(outsideTarget, path.join(linkParent, "outputs"), "dir");
      created = true;
    } catch {
      created = false;
    }
    if (created) {
      expect(resolveWorkspaceOutputsHostMountPath(convLinkId, "turn-none")).toBeNull();
    }
    fs.rmSync(outsideTarget, { recursive: true, force: true });
  });
});
