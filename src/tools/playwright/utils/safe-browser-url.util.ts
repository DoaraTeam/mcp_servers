import * as dns from "node:dns/promises";
import * as net from "node:net";
import type { LookupAddress } from "node:dns";
import type { Route } from "playwright";
import { McpError, ValidationError } from "@/core/errors.js";
import { PLAYWRIGHT_CONSTANTS } from "./browser-constants.js";

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupAddress[]>;

/**
 * Structured error signalling that manual user login or anti-bot verification is required.
 */
export class BrowserChallengeError extends McpError {
  constructor(
    message: string,
    public readonly url: string,
    details?: unknown,
  ) {
    super(message, "ELICITATION_REQUIRED", details, false);
    this.name = "BrowserChallengeError";
  }

  override toResponse() {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: true,
            retryable: false,
            code: this.code,
            message: this.message,
            url: this.url,
          }),
        },
      ],
      isError: true,
    };
  }
}

function normalizeHostForIpCheck(host: string): string {
  const lower = host.trim().toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function parseIpv4Octets(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((segment) => Number(segment));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("::ffff:")) return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  ) {
    return true;
  }
  return false;
}

/**
 * Checks whether an IPv4/IPv6 string points to loopback, link-local, metadata, or private space.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const normalized = normalizeHostForIpCheck(rawIp);
  const family = net.isIP(normalized);
  if (family === 4) return isPrivateOrReservedIpv4(normalized);
  if (family === 6) return isPrivateOrReservedIpv6(normalized);
  return true;
}

/**
 * Validates URL syntax, HTTP/HTTPS scheme, hostname blocklist, and literal IPs synchronously.
 */
export function parseAndValidateUrlSyntax(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ValidationError(`URL không hợp lệ: "${rawUrl}".`);
  }

  if (!PLAYWRIGHT_CONSTANTS.ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new ValidationError(
      `Scheme "${parsed.protocol}" không được phép. Chỉ hỗ trợ http: và https:.`,
    );
  }

  const hostLower = normalizeHostForIpCheck(parsed.hostname);
  if (!hostLower || PLAYWRIGHT_CONSTANTS.BLOCKED_HOSTNAMES.has(hostLower)) {
    throw new ValidationError(
      `Hostname "${parsed.hostname}" bị chặn vì chính sách bảo mật mạng nội bộ (SSRF).`,
    );
  }

  if (net.isIP(hostLower) > 0 && isBlockedIpAddress(hostLower)) {
    throw new ValidationError(
      `Địa chỉ IP nội bộ/loopback/metadata "${parsed.hostname}" bị chặn bởi SSRF Guard.`,
    );
  }

  return parsed;
}

/**
 * Performs syntactic check plus DNS resolution guard against private network targets.
 */
export async function assertSafeBrowserUrl(
  rawUrl: string,
  lookupAll: DnsLookupAllFn = (hostname, options) => dns.lookup(hostname, options),
): Promise<URL> {
  const parsed = parseAndValidateUrlSyntax(rawUrl);
  const host = normalizeHostForIpCheck(parsed.hostname);
  if (net.isIP(host) > 0) return parsed;

  let addresses: LookupAddress[];
  try {
    addresses = await lookupAll(host, { all: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ValidationError(
      `Không thể phân giải DNS cho host "${parsed.hostname}": ${message}`,
    );
  }

  if (addresses.length === 0) {
    throw new ValidationError(
      `Host "${parsed.hostname}" không trả về địa chỉ IP hợp lệ.`,
    );
  }

  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new ValidationError(
        `Domain "${parsed.hostname}" trỏ tới IP nội bộ bị chặn (${entry.address}).`,
      );
    }
  }

  return parsed;
}

/**
 * Builds a Playwright route interceptor that blocks HTTP redirects/subresources targeting internal IPs.
 */
export function createSsrfRouteHandler(
  lookupAll: DnsLookupAllFn = (hostname, options) => dns.lookup(hostname, options),
): (route: Route) => Promise<void> {
  return async (route: Route): Promise<void> => {
    const requestUrl = route.request().url();
    if (requestUrl === "about:blank" || requestUrl.startsWith("blob:")) {
      await route.continue();
      return;
    }

    try {
      await assertSafeBrowserUrl(requestUrl, lookupAll);
      await route.continue();
    } catch {
      await route.abort("blockedbyclient");
    }
  };
}
