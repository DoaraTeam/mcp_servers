import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { ToolExecutionError, ValidationError } from "@/core/errors.js";
import { PLAYWRIGHT_CONSTANTS } from "./browser-constants.js";
import { createSsrfRouteHandler } from "./safe-browser-url.util.js";
import type { InteractiveElementRef } from "./aria-snapshot.util.js";

export interface ManagedBrowserSession {
  key: string;
  ownerId: string;
  sessionKey: string;
  context: BrowserContext;
  page: Page;
  refMap: Map<string, string>;
  lastUsedAt: number;
}

export interface BrowserLauncherAdapter {
  launch: () => Promise<Browser>;
}

export interface BrowserSessionPoolOptions {
  maxConcurrentContexts?: number;
  idleTtlMs?: number;
  cleanupIntervalMs?: number;
  launcher?: BrowserLauncherAdapter;
}

function sanitizeKeySegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9_.-]/g, "_");
  return cleaned || fallback;
}

/**
 * Manages lazy Chromium startup and owner+session isolated BrowserContexts with idle TTL cleanup.
 */
export class BrowserSessionPool {
  private readonly sessions = new Map<string, ManagedBrowserSession>();
  private readonly maxConcurrentContexts: number;
  private readonly idleTtlMs: number;
  private readonly launcher: BrowserLauncherAdapter;
  private browserPromise: Promise<Browser> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: BrowserSessionPoolOptions = {}) {
    this.maxConcurrentContexts =
      options.maxConcurrentContexts ?? PLAYWRIGHT_CONSTANTS.MAX_CONCURRENT_CONTEXTS;
    this.idleTtlMs = options.idleTtlMs ?? PLAYWRIGHT_CONSTANTS.CONTEXT_IDLE_TTL_MS;
    this.launcher = options.launcher ?? {
      launch: () => chromium.launch({ headless: true }),
    };

    const intervalMs =
      options.cleanupIntervalMs ?? PLAYWRIGHT_CONSTANTS.CLEANUP_INTERVAL_MS;
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        void this.evictIdleSessions();
      }, intervalMs);
      this.cleanupTimer.unref();
    }
  }

  public static buildCompositeKey(ownerId?: string, sessionKey?: string): string {
    const safeOwner = sanitizeKeySegment(ownerId, "default");
    const safeSession = sanitizeKeySegment(sessionKey, "default");
    return `${safeOwner}::${safeSession}`;
  }

  public get activeCount(): number {
    return this.sessions.size;
  }

  private async getOrLaunchBrowser(): Promise<Browser> {
    if (!this.browserPromise) {
      this.browserPromise = this.launcher.launch().catch((error: unknown) => {
        this.browserPromise = null;
        const detail = error instanceof Error ? error.message : String(error);
        throw new ToolExecutionError(
          PLAYWRIGHT_CONSTANTS.PROVIDER_ID,
          `Không thể khởi động trình duyệt headless Chromium (${detail}). Hãy chạy "npx playwright install chromium" trên máy chủ MCP.`,
          undefined,
          false,
        );
      });
    }
    return this.browserPromise;
  }

  /**
   * Acquires or creates an isolated BrowserContext for `(ownerId, sessionKey)`.
   */
  public async acquireSession(
    ownerId?: string,
    sessionKey?: string,
  ): Promise<ManagedBrowserSession> {
    await this.evictIdleSessions();

    const compositeKey = BrowserSessionPool.buildCompositeKey(ownerId, sessionKey);
    const existing = this.sessions.get(compositeKey);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    if (this.sessions.size >= this.maxConcurrentContexts) {
      throw new ToolExecutionError(
        PLAYWRIGHT_CONSTANTS.PROVIDER_ID,
        `Đạt giới hạn ${this.maxConcurrentContexts} phiên trình duyệt đồng thời. Vui lòng thử lại sau hoặc gọi browser_close.`,
        undefined,
        true,
      );
    }

    const browser = await this.getOrLaunchBrowser();
    const context = await browser.newContext({ acceptDownloads: true });
    await context.route("**/*", createSsrfRouteHandler());
    const page = await context.newPage();

    const session: ManagedBrowserSession = {
      key: compositeKey,
      ownerId: sanitizeKeySegment(ownerId, "default"),
      sessionKey: sanitizeKeySegment(sessionKey, "default"),
      context,
      page,
      refMap: new Map<string, string>(),
      lastUsedAt: Date.now(),
    };
    this.sessions.set(compositeKey, session);
    return session;
  }

  public getExistingSession(
    ownerId?: string,
    sessionKey?: string,
  ): ManagedBrowserSession {
    const compositeKey = BrowserSessionPool.buildCompositeKey(ownerId, sessionKey);
    const existing = this.sessions.get(compositeKey);
    if (!existing) {
      throw new ValidationError(
        "Chưa có phiên trình duyệt nào đang mở. Hãy gọi browser_open trước.",
      );
    }
    existing.lastUsedAt = Date.now();
    return existing;
  }

  public updateRefs(
    session: ManagedBrowserSession,
    refs: readonly InteractiveElementRef[],
  ): void {
    session.refMap.clear();
    for (const item of refs) {
      session.refMap.set(item.ref, item.selector);
    }
  }

  public resolveTargetSelector(
    session: ManagedBrowserSession,
    target: string,
  ): string {
    const trimmed = target.trim();
    if (!trimmed) {
      throw new ValidationError("target không được để trống.");
    }
    const mapped = session.refMap.get(trimmed);
    if (mapped) return mapped;
    return trimmed;
  }

  public async closeSession(ownerId?: string, sessionKey?: string): Promise<boolean> {
    const compositeKey = BrowserSessionPool.buildCompositeKey(ownerId, sessionKey);
    const session = this.sessions.get(compositeKey);
    if (!session) return false;
    this.sessions.delete(compositeKey);
    await session.context.close().catch(() => undefined);
    return true;
  }

  public async evictIdleSessions(now = Date.now()): Promise<number> {
    let closed = 0;
    for (const [key, session] of this.sessions.entries()) {
      if (now - session.lastUsedAt < this.idleTtlMs) continue;
      this.sessions.delete(key);
      await session.context.close().catch(() => undefined);
      closed++;
    }
    return closed;
  }

  public async closeAll(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const key of Array.from(this.sessions.keys())) {
      const session = this.sessions.get(key);
      this.sessions.delete(key);
      if (session) {
        await session.context.close().catch(() => undefined);
      }
    }
    if (this.browserPromise) {
      const browser = await this.browserPromise.catch(() => null);
      this.browserPromise = null;
      await browser?.close().catch(() => undefined);
    }
  }
}
