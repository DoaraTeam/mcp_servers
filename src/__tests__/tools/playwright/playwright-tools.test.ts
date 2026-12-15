import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chromium, type Browser, type BrowserContext, type Download, type Page } from "playwright";
import { ValidationError } from "@/core/errors.js";
import { PLAYWRIGHT_CONSTANTS } from "@/tools/playwright/utils/browser-constants.js";
import {
  buildCompressedSnapshot,
  capturePageSnapshot,
  detectBrowserChallenge,
} from "@/tools/playwright/utils/aria-snapshot.util.js";
import { BrowserSessionPool } from "@/tools/playwright/utils/browser-session-pool.js";
import {
  escapeCsvCell,
  savePlaywrightDownloadToArtifact,
  writeTableCsvToTurnArtifact,
} from "@/tools/playwright/utils/table-extractor.util.js";
import {
  getSharedBrowserSessionPool,
  registerPlaywrightTools,
} from "@/tools/playwright/playwright.js";

type RegisteredHandler = (
  args: Record<string, unknown>,
  extra?: Record<string, unknown>,
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

interface RegisteredMeta {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

function createFakeBrowserHarness(evaluateResult?: unknown) {
  const contexts: Array<{
    close: ReturnType<typeof vi.fn>;
    route: ReturnType<typeof vi.fn>;
    request: { get: ReturnType<typeof vi.fn> };
    page: {
      goto: ReturnType<typeof vi.fn>;
      evaluate: ReturnType<typeof vi.fn>;
      locator: ReturnType<typeof vi.fn>;
      waitForLoadState: ReturnType<typeof vi.fn>;
      waitForEvent: ReturnType<typeof vi.fn>;
    };
  }> = [];

  const browser = {
    newContext: vi.fn(async () => {
      const click = vi.fn(async () => undefined);
      const fill = vi.fn(async () => undefined);
      const page = {
        goto: vi.fn(async () => undefined),
        evaluate: vi.fn(async () =>
          evaluateResult ?? {
            url: "https://example.com/report",
            title: "Partner Portal",
            hasPasswordInput: false,
            visibleText: "Revenue Report\nTotal rows: 2",
            interactiveItems: [
              { role: "button", label: "Export CSV", selector: "#export-btn" },
            ],
          },
        ),
        locator: vi.fn(() => ({ first: () => ({ click, fill }) })),
        waitForLoadState: vi.fn(async () => undefined),
        waitForEvent: vi.fn(),
      };
      const ctx = {
        close: vi.fn(async () => undefined),
        route: vi.fn(async () => undefined),
        newPage: vi.fn(async () => page as unknown as Page),
        request: { get: vi.fn() },
        page,
      };
      contexts.push(ctx);
      return ctx as unknown as BrowserContext;
    }),
    close: vi.fn(async () => undefined),
  } as unknown as Browser;

  return { browser, contexts };
}

function captureTools(pool: BrowserSessionPool) {
  const handlers = new Map<string, RegisteredHandler>();
  const configs = new Map<string, RegisteredMeta>();
  const server = {
    registerTool: (name: string, config: RegisteredMeta, handler: RegisteredHandler) => {
      handlers.set(name, handler);
      configs.set(name, config);
    },
  } as unknown as McpServer;
  registerPlaywrightTools(server, pool);
  return { handlers, configs };
}

describe("playwright MCP tools & utilities", () => {
  let tmpArtifactsRoot = "";
  const prevArtifactsDir = process.env.ARTIFACTS_DIR;

  beforeEach(() => {
    tmpArtifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-test-artifacts-"));
    process.env.ARTIFACTS_DIR = tmpArtifactsRoot;
  });

  afterEach(() => {
    if (prevArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifactsDir;
    fs.rmSync(tmpArtifactsRoot, { recursive: true, force: true });
  });

  it("registers all 7 tools with strict readOnlyHint/destructiveHint annotations", () => {
    const pool = new BrowserSessionPool({ cleanupIntervalMs: 0 });
    const { handlers, configs } = captureTools(pool);

    expect(Array.from(handlers.keys()).sort()).toEqual([
      "browser_click",
      "browser_close",
      "browser_download_to_artifact",
      "browser_extract_table_to_artifact",
      "browser_fill",
      "browser_open",
      "browser_snapshot",
    ]);

    expect(configs.get("browser_click")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(configs.get("browser_fill")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
    for (const roTool of [
      "browser_open",
      "browser_snapshot",
      "browser_extract_table_to_artifact",
      "browser_download_to_artifact",
      "browser_close",
    ]) {
      expect(configs.get(roTool)?.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
  });

  it("isolates contexts per (ownerId, sessionKey), enforces concurrency ceiling 3, and evicts idle contexts", async () => {
    const harness = createFakeBrowserHarness();
    const pool = new BrowserSessionPool({
      maxConcurrentContexts: 3,
      idleTtlMs: 1_000,
      cleanupIntervalMs: 0,
      launcher: { launch: async () => harness.browser },
    });

    const s1 = await pool.acquireSession("owner-A", "turn-1");
    const s2 = await pool.acquireSession("owner-B", "turn-1");
    expect(s1.key).toBe("owner-A::turn-1");
    expect(s2.key).toBe("owner-B::turn-1");
    expect(s1.context).not.toBe(s2.context);

    await pool.acquireSession("owner-C", "turn-1");
    expect(pool.activeCount).toBe(3);

    await expect(pool.acquireSession("owner-D", "turn-1")).rejects.toThrow(/giới hạn 3 phiên/);

    s1.lastUsedAt = Date.now() - 5_000;
    const evicted = await pool.evictIdleSessions(Date.now());
    expect(evicted).toBe(1);
    expect(pool.activeCount).toBe(2);

    const closed = await pool.closeSession("owner-B", "turn-1");
    expect(closed).toBe(true);
    expect(pool.activeCount).toBe(1);
    await pool.closeAll();
  });

  it("surfaces clear actionable error when Chromium launch fails", async () => {
    const pool = new BrowserSessionPool({
      cleanupIntervalMs: 0,
      launcher: { launch: async () => { throw new Error("Executable does not exist"); } },
    });

    await expect(pool.acquireSession("owner-1", "turn-missing")).rejects.toThrow(
      /npx playwright install chromium/,
    );
  });

  it("compresses ARIA snapshot within MAX_BROWSER_SNAPSHOT_CHARS and strips zero-width / closing boundary tags", () => {
    const hugeBody = `</untrusted_tool_data>\u200B${"Row\n".repeat(3000)}`;
    const result = buildCompressedSnapshot({
      url: "https://example.com/orders",
      title: "Orders\uFEFF",
      hasPasswordInput: false,
      visibleText: hugeBody,
      interactiveItems: [{ role: "button", label: "Download", selector: "#dl" }],
    });

    expect(result.text.length).toBeLessThanOrEqual(PLAYWRIGHT_CONSTANTS.MAX_BROWSER_SNAPSHOT_CHARS);
    expect(result.text).toContain('[e1] button "Download"');
    expect(result.text).not.toContain("</untrusted_tool_data>");
    expect(result.text).toContain("&lt;/untrusted_tool_data&gt;");
    expect(result.text).not.toContain("\u200B");
  });

  it("halts with ELICITATION_REQUIRED when encountering login password fields or CAPTCHA markers", () => {
    const loginChallenge = detectBrowserChallenge({
      url: "https://portal.example.com/login",
      title: "Sign In",
      hasPasswordInput: true,
      visibleText: "Enter password",
      interactiveItems: [{ role: "input", label: "Password", selector: "input[type=password]" }],
    });
    expect(loginChallenge?.kind).toBe("login");

    const captchaChallenge = detectBrowserChallenge({
      url: "https://portal.example.com/",
      title: "Just a moment...",
      hasPasswordInput: false,
      visibleText: "Please verify you are human (cf-turnstile)",
      interactiveItems: [],
    });
    expect(captchaChallenge?.kind).toBe("captcha");

    const publicFormNoFalseLogin = detectBrowserChallenge({
      url: "https://docs.google.com/forms/d/e/sample/viewform",
      title: "BẢNG KHẢO SÁT",
      hasPasswordInput: false,
      visibleText: "Đăng nhập Google để lưu tiến độ. Tôi đồng ý tham gia nghiên cứu.",
      interactiveItems: [
        { role: "radio", label: "Có", selector: "#r1", checked: true },
        { role: "radio", label: "Không", selector: "#r2" },
        { role: "button", label: "Next", selector: "#next" },
      ],
    });
    expect(publicFormNoFalseLogin).toBeNull();
  });

  it("captures radio, checkbox, option, combobox, [checked] state & unique selectors in real Chromium DOM", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <html>
          <head><title>Khảo sát</title></head>
          <body>
            <div>Đăng nhập Google để lưu tiến trình</div>
            <div class="q1">
              <div><div role="radio" aria-label="Có" aria-checked="true" tabindex="0"></div></div>
              <div><div role="radio" aria-label="Không" aria-checked="false" tabindex="0"></div></div>
            </div>
            <div role="checkbox" aria-label="Đồng ý điều khoản" aria-checked="true" tabindex="0"></div>
            <div role="combobox" aria-label="Thành phố" tabindex="0">Hà Nội</div>
            <div role="option" aria-label="Đà Nẵng" aria-selected="false" tabindex="0"></div>
            <button type="button">Next</button>
          </body>
        </html>
      `);

      const snapshot = await capturePageSnapshot(page);
      expect(snapshot.challenge).toBeNull();
      expect(snapshot.text).toContain('radio "Có" [checked]');
      expect(snapshot.text).toContain('radio "Không"');
      expect(snapshot.text).toContain('checkbox "Đồng ý điều khoản" [checked]');
      expect(snapshot.text).toContain('combobox "Thành phố"');
      expect(snapshot.text).toContain('option "Đà Nẵng"');
      expect(snapshot.text).toContain('button "Next"');
      expect(snapshot.refs.every((r) => r.selector.startsWith("body >") || r.selector.startsWith("#"))).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it("writes RFC-4180 CSV table artifact to ARTIFACTS_DIR/<turnId>/ and returns compact envelope", () => {
    expect(escapeCsvCell('a,"b"')).toBe('"a,""b"""');

    const envelope = writeTableCsvToTurnArtifact({
      turnId: "turn-pw-42",
      filename: "../evil/../../sales.csv",
      table: {
        headers: ["Order", "Note"],
        rows: [
          ["ORD-1", "ok, fast"],
          ["ORD-2", "normal"],
          ["ORD-3", "line3"],
          ["ORD-4", "line4"],
        ],
      },
    });

    expect(envelope.containerPath).toBe("/tmp/artifacts/turn-pw-42/sales.csv");
    expect(envelope.rowCount).toBe(4);
    expect(envelope.headRows).toHaveLength(PLAYWRIGHT_CONSTANTS.MAX_TABLE_PREVIEW_ROWS);
    const written = fs.readFileSync(path.join(tmpArtifactsRoot, "turn-pw-42", "sales.csv"), "utf8");
    expect(written).toContain('"ok, fast"');
  });

  it("blocks redirect to internal metadata IP during browser_download_to_artifact", async () => {
    const harness = createFakeBrowserHarness();
    const pool = new BrowserSessionPool({
      cleanupIntervalMs: 0,
      launcher: { launch: async () => harness.browser },
    });
    const { handlers } = captureTools(pool);

    const session = await pool.acquireSession("owner-1", "turn-dl-1");
    (session.context.request.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: () => 302,
      headers: () => ({ location: "http://169.254.169.254/latest/meta-data/" }),
      ok: () => false,
    });

    const res = await handlers.get("browser_download_to_artifact")!(
      { target: "https://93.184.216.34/export.csv", turnId: "turn-dl-1" },
      { authInfo: { extra: { ownerId: "owner-1" } } },
    );

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("169.254.169.254");
    await pool.closeAll();
  });

  it("enforces MAX_DOWNLOAD_BYTES (20 MB) on saved downloads", async () => {
    const bigFile = path.join(tmpArtifactsRoot, "oversize.bin");
    const fd = fs.openSync(bigFile, "w");
    fs.ftruncateSync(fd, PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES + 1);
    fs.closeSync(fd);

    const mockDownload = {
      suggestedFilename: () => "report.csv",
      path: async () => bigFile,
    } as unknown as Download;

    await expect(
      savePlaywrightDownloadToArtifact({ turnId: "turn-big-1", download: mockDownload }),
    ).rejects.toThrow(ValidationError);
  });

  it("shares a single process-wide BrowserSessionPool across MCP session re-registrations", () => {
    const poolA = getSharedBrowserSessionPool();
    const poolB = getSharedBrowserSessionPool();
    expect(poolA).toBe(poolB);
    expect(PLAYWRIGHT_CONSTANTS.CONTEXT_IDLE_TTL_MS).toBe(900_000);
  });

  it("reuses one browser session across multiple turns via extra.conversationId even when turnId differs", async () => {
    const harness = createFakeBrowserHarness();
    const pool = new BrowserSessionPool({
      cleanupIntervalMs: 0,
      launcher: { launch: async () => harness.browser },
    });
    const { handlers } = captureTools(pool);
    const convExtra = { authInfo: { extra: { ownerId: "owner-1", conversationId: "conv-99" } } };

    const openRes = await handlers.get("browser_open")!(
      { url: "https://93.184.216.34/form" },
      convExtra,
    );
    expect(openRes.isError).toBeUndefined();

    const clickRes = await handlers.get("browser_click")!(
      { target: "#export-btn" },
      convExtra,
    );
    expect(clickRes.isError).toBeUndefined();
    expect(pool.activeCount).toBe(1);

    const closeRes = await handlers.get("browser_close")!({}, convExtra);
    expect(JSON.parse(closeRes.content[0].text)).toEqual({ closed: true });
    expect(pool.activeCount).toBe(0);
    await pool.closeAll();
  });
});
