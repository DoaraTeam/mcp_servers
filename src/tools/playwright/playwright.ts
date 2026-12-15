import * as fs from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import {
  resolveSafeTurnFilePath,
  sanitizeArtifactFilename,
  sanitizeTurnId,
} from "@/core/turn-artifacts.js";
import { PLAYWRIGHT_CONSTANTS } from "./utils/browser-constants.js";
import { capturePageSnapshot } from "./utils/aria-snapshot.util.js";
import { BrowserSessionPool } from "./utils/browser-session-pool.js";
import {
  assertSafeBrowserUrl,
  BrowserChallengeError,
} from "./utils/safe-browser-url.util.js";
import {
  extractTableFromPage,
  savePlaywrightDownloadToArtifact,
  writeTableCsvToTurnArtifact,
} from "./utils/table-extractor.util.js";

interface ToolRequestExtra {
  authInfo?: {
    extra?: Record<string, unknown>;
  };
}

const MAX_URL_REDIRECT_HOPS = 5;

function extractOwnerId(extra: ToolRequestExtra | undefined): string {
  const raw = extra?.authInfo?.extra?.["ownerId"];
  return typeof raw === "string" && raw.trim() ? raw.trim() : "default";
}

function resolveTurnSessionId(turnId: string | undefined): string {
  return turnId?.trim() || "turn-default";
}

function resolveBrowserSessionKey(
  extra: ToolRequestExtra | undefined,
  turnId?: string,
): string {
  const convId = extra?.authInfo?.extra?.["conversationId"];
  if (typeof convId === "string" && convId.trim()) {
    return convId.trim();
  }
  return resolveTurnSessionId(turnId);
}

function isUrlTarget(target: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(target.trim());
}

async function captureAndCheckSnapshot(
  pool: BrowserSessionPool,
  session: Awaited<ReturnType<BrowserSessionPool["acquireSession"]>>,
) {
  const snapshot = await capturePageSnapshot(session.page);
  pool.updateRefs(session, snapshot.refs);
  if (snapshot.challenge) {
    throw new BrowserChallengeError(snapshot.challenge.message, snapshot.url, {
      challengeKind: snapshot.challenge.kind,
    });
  }
  return { content: [{ type: "text" as const, text: snapshot.text }] };
}

async function downloadUrlToTurnArtifact(params: {
  pool: BrowserSessionPool;
  ownerId: string;
  sessionKey: string;
  turnId: string;
  rawUrl: string;
  filename?: string;
}) {
  const safeTurnId = sanitizeTurnId(params.turnId);
  const session = await params.pool.acquireSession(params.ownerId, params.sessionKey);

  let currentUrl = (await assertSafeBrowserUrl(params.rawUrl)).toString();
  let finalResponse = await session.context.request.get(currentUrl, {
    maxRedirects: 0,
    timeout: PLAYWRIGHT_CONSTANTS.DOWNLOAD_TIMEOUT_MS,
  });

  for (let hop = 0; hop < MAX_URL_REDIRECT_HOPS; hop++) {
    const status = finalResponse.status();
    const location = finalResponse.headers()["location"];
    if (status < 300 || status >= 400 || !location) break;

    const resolvedRedirect = new URL(location, currentUrl).toString();
    currentUrl = (await assertSafeBrowserUrl(resolvedRedirect)).toString();
    finalResponse = await session.context.request.get(currentUrl, {
      maxRedirects: 0,
      timeout: PLAYWRIGHT_CONSTANTS.DOWNLOAD_TIMEOUT_MS,
    });
  }

  if (finalResponse.status() >= 300 && finalResponse.status() < 400) {
    throw new ValidationError(
      `Vượt quá giới hạn chuyển hướng tối đa (${MAX_URL_REDIRECT_HOPS}).`,
    );
  }
  if (!finalResponse.ok()) {
    throw new ValidationError(
      `Tải file thất bại với HTTP status ${finalResponse.status()}.`,
    );
  }

  const buffer = await finalResponse.body();
  if (buffer.byteLength > PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES) {
    throw new ValidationError(
      `File tải về vượt quá giới hạn ${PLAYWRIGHT_CONSTANTS.MAX_DOWNLOAD_BYTES} bytes (${buffer.byteLength} bytes).`,
    );
  }

  const parsedFinal = new URL(currentUrl);
  const inferredName =
    parsedFinal.pathname.split("/").filter(Boolean).pop() || "download.bin";
  const safeFile = sanitizeArtifactFilename(params.filename || inferredName);
  const hostPath = resolveSafeTurnFilePath(safeTurnId, safeFile);
  fs.writeFileSync(hostPath, buffer);

  return {
    containerPath: `/tmp/artifacts/${safeTurnId}/${safeFile}`,
    filename: safeFile,
    bytes: buffer.byteLength,
  };
}

let sharedBrowserPool: BrowserSessionPool | undefined;

/**
 * Returns a process-wide shared BrowserSessionPool so MCP session reconnects
 * retain live `(ownerId, turnId)` browser contexts.
 */
export function getSharedBrowserSessionPool(): BrowserSessionPool {
  if (!sharedBrowserPool) {
    sharedBrowserPool = new BrowserSessionPool();
  }
  return sharedBrowserPool;
}

/**
 * Registers the 7 compact on-demand Playwright tools onto an MCP server instance.
 */
export function registerPlaywrightTools(
  server: McpServer,
  pool: BrowserSessionPool = getSharedBrowserSessionPool(),
): void {
  server.registerTool(
    "browser_open",
    {
      description:
        "Open an HTTP/HTTPS web URL in an isolated headless Chromium session and return a token-diet interactive snapshot.",
      inputSchema: {
        url: z.string().min(1).describe("Target HTTP/HTTPS URL"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "browser_open",
      async (args: { url: string }, extra: ToolRequestExtra) => {
        const safeUrl = await assertSafeBrowserUrl(args.url);
        const session = await pool.acquireSession(
          extractOwnerId(extra),
          resolveBrowserSessionKey(extra),
        );
        await session.page.goto(safeUrl.toString(), {
          waitUntil: "domcontentloaded",
          timeout: PLAYWRIGHT_CONSTANTS.NAVIGATION_TIMEOUT_MS,
        });
        return captureAndCheckSnapshot(pool, session);
      },
    ),
  );

  server.registerTool(
    "browser_snapshot",
    {
      description:
        "Inspect the currently open page and return numbered interactive refs ([e1], [e2]) plus bounded visible text.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "browser_snapshot",
      async (_args: Record<string, never>, extra: ToolRequestExtra) => {
        const session = pool.getExistingSession(
          extractOwnerId(extra),
          resolveBrowserSessionKey(extra),
        );
        return captureAndCheckSnapshot(pool, session);
      },
    ),
  );

  server.registerTool(
    "browser_click",
    {
      description:
        "Click an interactive control by ref ([e1]) or CSS selector on the active page.",
      inputSchema: {
        target: z.string().min(1).describe("Element ref (e.g. [e1]) or CSS selector"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "browser_click",
      async (args: { target: string }, extra: ToolRequestExtra) => {
        const session = pool.getExistingSession(
          extractOwnerId(extra),
          resolveBrowserSessionKey(extra),
        );
        const selector = pool.resolveTargetSelector(session, args.target);
        await session.page.locator(selector).first().click({
          timeout: PLAYWRIGHT_CONSTANTS.ACTION_TIMEOUT_MS,
        });
        await session.page
          .waitForLoadState("domcontentloaded", {
            timeout: PLAYWRIGHT_CONSTANTS.ACTION_TIMEOUT_MS,
          })
          .catch(() => undefined);
        return captureAndCheckSnapshot(pool, session);
      },
    ),
  );

  server.registerTool(
    "browser_fill",
    {
      description:
        "Fill text into an input control identified by ref ([e1]) or CSS selector on the active page.",
      inputSchema: {
        target: z.string().min(1).describe("Element ref (e.g. [e1]) or CSS selector"),
        value: z.string().describe("Input value to fill"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "browser_fill",
      async (
        args: { target: string; value: string },
        extra: ToolRequestExtra,
      ) => {
        const session = pool.getExistingSession(
          extractOwnerId(extra),
          resolveBrowserSessionKey(extra),
        );
        const selector = pool.resolveTargetSelector(session, args.target);
        await session.page.locator(selector).first().fill(args.value, {
          timeout: PLAYWRIGHT_CONSTANTS.ACTION_TIMEOUT_MS,
        });
        return captureAndCheckSnapshot(pool, session);
      },
    ),
  );

  server.registerTool(
    "browser_extract_table_to_artifact",
    {
      description:
        "Extract an HTML table from the active page directly to /tmp/artifacts/<turnId>/ as CSV and return compact metadata for compute.run_python.",
      inputSchema: {
        turnId: z.string().optional().describe("Execution turn identifier"),
        tableIndex: z.number().int().min(0).optional().describe("Zero-based table index"),
        selector: z.string().optional().describe("Optional CSS selector targeting a table"),
        filename: z.string().optional().describe("Target CSV filename inside artifacts dir"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "browser_extract_table_to_artifact",
      async (
        args: {
          turnId?: string;
          tableIndex?: number;
          selector?: string;
          filename?: string;
        },
        extra: ToolRequestExtra,
      ) => {
        const turnId = resolveTurnSessionId(args.turnId);
        const sessionKey = resolveBrowserSessionKey(extra, args.turnId);
        const session = pool.getExistingSession(extractOwnerId(extra), sessionKey);
        const table = await extractTableFromPage(session.page, {
          tableIndex: args.tableIndex,
          selector: args.selector,
        });
        const envelope = writeTableCsvToTurnArtifact({
          turnId,
          filename: args.filename,
          table,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
        };
      },
    ),
  );

  server.registerTool(
    "browser_download_to_artifact",
    {
      description:
        "Download a report file (via element ref/selector click or direct HTTP/HTTPS URL) directly to /tmp/artifacts/<turnId>/ within 20 MB.",
      inputSchema: {
        target: z
          .string()
          .min(1)
          .describe("Direct HTTP/HTTPS URL, element ref ([e1]), or CSS selector"),
        turnId: z.string().optional().describe("Execution turn identifier"),
        filename: z.string().optional().describe("Optional output filename"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "browser_download_to_artifact",
      async (
        args: { target: string; turnId?: string; filename?: string },
        extra: ToolRequestExtra,
      ) => {
        const turnId = resolveTurnSessionId(args.turnId);
        const sessionKey = resolveBrowserSessionKey(extra, args.turnId);
        const ownerId = extractOwnerId(extra);

        if (isUrlTarget(args.target)) {
          const savedFromUrl = await downloadUrlToTurnArtifact({
            pool,
            ownerId,
            sessionKey,
            turnId,
            rawUrl: args.target,
            filename: args.filename,
          });
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(savedFromUrl, null, 2) },
            ],
          };
        }

        const session = pool.getExistingSession(ownerId, sessionKey);
        const selector = pool.resolveTargetSelector(session, args.target);
        const [download] = await Promise.all([
          session.page.waitForEvent("download", {
            timeout: PLAYWRIGHT_CONSTANTS.DOWNLOAD_TIMEOUT_MS,
          }),
          session.page.locator(selector).first().click({
            timeout: PLAYWRIGHT_CONSTANTS.ACTION_TIMEOUT_MS,
          }),
        ]);

        const saved = await savePlaywrightDownloadToArtifact({
          turnId: sanitizeTurnId(turnId),
          filename: args.filename,
          download,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(saved, null, 2) }],
        };
      },
    ),
  );

  server.registerTool(
    "browser_close",
    {
      description: "Close the current isolated browser session immediately.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    withErrorHandling(
      "browser_close",
      async (_args: Record<string, never>, extra: ToolRequestExtra) => {
        const closed = await pool.closeSession(
          extractOwnerId(extra),
          resolveBrowserSessionKey(extra),
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ closed }) }],
        };
      },
    ),
  );
}
