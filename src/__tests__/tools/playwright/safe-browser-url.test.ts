import { describe, expect, it, vi } from "vitest";
import type { Route } from "playwright";
import { ValidationError } from "@/core/errors.js";
import {
  assertSafeBrowserUrl,
  BrowserChallengeError,
  createSsrfRouteHandler,
  isBlockedIpAddress,
  parseAndValidateUrlSyntax,
  type DnsLookupAllFn,
} from "@/tools/playwright/utils/safe-browser-url.util.js";

describe("safe-browser-url.util", () => {
  it("accepts public HTTP/HTTPS URLs resolving to public IPs", async () => {
    const publicDns: DnsLookupAllFn = async () => [{ address: "93.184.216.34", family: 4 }];
    const parsed = await assertSafeBrowserUrl("https://example.com/reports", publicDns);
    expect(parsed.hostname).toBe("example.com");
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "chrome://settings",
    "http://localhost:3000",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://127.0.0.1:8080/admin",
    "http://10.0.0.5/internal",
    "http://172.16.0.1/",
    "http://192.168.1.10/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://[::1]:9222/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[::ffff:127.0.0.1]/",
  ])("blocks dangerous/private URL synchronously: %s", (badUrl) => {
    expect(() => parseAndValidateUrlSyntax(badUrl)).toThrow(ValidationError);
  });

  it("blocks public-looking hostname whose DNS resolves to a private or metadata IP", async () => {
    const rebindDns: DnsLookupAllFn = async () => [{ address: "169.254.169.254", family: 4 }];
    await expect(assertSafeBrowserUrl("https://rebind.attacker.test/", rebindDns)).rejects.toThrow(
      ValidationError,
    );
  });

  it("classifies public vs reserved IPv4/IPv6 addresses accurately", () => {
    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
    expect(isBlockedIpAddress("172.32.0.1")).toBe(false);
    expect(isBlockedIpAddress("172.31.255.254")).toBe(true);
    expect(isBlockedIpAddress("127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("not-an-ip")).toBe(true);
  });

  it("route handler blocks SSRF redirect/subresource requests and continues safe targets", async () => {
    const mockDns: DnsLookupAllFn = async (host) => {
      if (host === "evil-internal.test") return [{ address: "10.1.2.3", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    };
    const handler = createSsrfRouteHandler(mockDns);

    const makeRoute = (url: string) => {
      const continueFn = vi.fn(async () => undefined);
      const abortFn = vi.fn(async () => undefined);
      const route = {
        request: () => ({ url: () => url }),
        continue: continueFn,
        abort: abortFn,
      } as unknown as Route;
      return { route, continueFn, abortFn };
    };

    const safe = makeRoute("https://portal.example.org/data.csv");
    await handler(safe.route);
    expect(safe.continueFn).toHaveBeenCalledTimes(1);
    expect(safe.abortFn).not.toHaveBeenCalled();

    const blocked = makeRoute("https://evil-internal.test/secret");
    await handler(blocked.route);
    expect(blocked.abortFn).toHaveBeenCalledWith("blockedbyclient");
    expect(blocked.continueFn).not.toHaveBeenCalled();
  });

  it("formats BrowserChallengeError as structured ELICITATION_REQUIRED payload with url", () => {
    const err = new BrowserChallengeError("Login required", "https://portal.example.org/login");
    const response = err.toResponse();
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0].text)).toEqual({
      error: true,
      retryable: false,
      code: "ELICITATION_REQUIRED",
      message: "Login required",
      url: "https://portal.example.org/login",
    });
  });
});
