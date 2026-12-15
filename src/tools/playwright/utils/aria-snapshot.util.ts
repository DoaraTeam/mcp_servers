import type { Page } from "playwright";
import { PLAYWRIGHT_CONSTANTS } from "./browser-constants.js";

export interface InteractiveElementRef {
  ref: string;
  role: string;
  label: string;
  selector: string;
  checked?: boolean;
}

export interface PageTelemetryInput {
  url: string;
  title: string;
  hasPasswordInput: boolean;
  hasOtpInput?: boolean;
  visibleText: string;
  interactiveItems: Array<{
    role: string;
    label: string;
    selector: string;
    checked?: boolean;
  }>;
}

export interface ChallengeDetectionResult {
  kind: "captcha" | "login";
  message: string;
}

export interface CompressedSnapshotResult {
  url: string;
  title: string;
  text: string;
  refs: InteractiveElementRef[];
  challenge: ChallengeDetectionResult | null;
}

const ZERO_WIDTH_AND_BIDI_REGEX = /[\u200B-\u200D\uFEFF\u202A-\u202E\u2060-\u206F]/g;
const MAX_LOGIN_FORM_CONTROLS = 10;
const AUTH_URL_REGEX = /(\/(?:signin|sign-in|login|log-in|oauth)|accounts\.google\.)/i;
const TRUNCATION_SUFFIX = "\n...[truncated]";

function sanitizeVisibleString(raw: string): string {
  return raw
    .replace(ZERO_WIDTH_AND_BIDI_REGEX, "")
    .replace(/<\/untrusted_tool_data>/gi, "&lt;/untrusted_tool_data&gt;")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Detects CAPTCHA/anti-bot walls or login/OTP screens where automation must halt cleanly.
 */
export function detectBrowserChallenge(
  telemetry: PageTelemetryInput,
): ChallengeDetectionResult | null {
  const combined = `${telemetry.title}\n${telemetry.visibleText}`.toLowerCase();
  const matchedCaptcha = PLAYWRIGHT_CONSTANTS.CAPTCHA_MARKERS.find((marker) =>
    combined.includes(marker),
  );
  if (matchedCaptcha) {
    return {
      kind: "captcha",
      message: `Trang web yêu cầu xác minh chống bot / CAPTCHA (${matchedCaptcha}). Vui lòng mở ${telemetry.url} và tự xác minh thủ công rồi tiếp tục.`,
    };
  }

  if (telemetry.hasPasswordInput || telemetry.hasOtpInput) {
    return {
      kind: "login",
      message: `Phát hiện màn hình đăng nhập yêu cầu mật khẩu/OTP tại ${telemetry.url}. Hệ thống dừng tự động để bạn tự đăng nhập an toàn.`,
    };
  }

  const matchedLogin = PLAYWRIGHT_CONSTANTS.LOGIN_MARKERS.find((marker) =>
    combined.includes(marker),
  );
  if (
    matchedLogin &&
    AUTH_URL_REGEX.test(telemetry.url) &&
    telemetry.interactiveItems.length <= MAX_LOGIN_FORM_CONTROLS
  ) {
    return {
      kind: "login",
      message: `Trang ${telemetry.url} đang yêu cầu xác thực/đăng nhập (${matchedLogin}). Vui lòng đăng nhập thủ công trước khi tiếp tục.`,
    };
  }

  return null;
}

/**
 * Compresses page DOM telemetry into numbered interactive refs plus bounded visible text.
 */
export function buildCompressedSnapshot(
  telemetry: PageTelemetryInput,
): CompressedSnapshotResult {
  const challenge = detectBrowserChallenge(telemetry);
  const refs: InteractiveElementRef[] = [];
  const limitedItems = telemetry.interactiveItems.slice(
    0,
    PLAYWRIGHT_CONSTANTS.MAX_INTERACTIVE_REFS,
  );

  for (let i = 0; i < limitedItems.length; i++) {
    const item = limitedItems[i];
    const cleanLabel = sanitizeVisibleString(item.label).slice(
      0,
      PLAYWRIGHT_CONSTANTS.MAX_ELEMENT_LABEL_CHARS,
    );
    const refEntry: InteractiveElementRef = {
      ref: `[e${i + 1}]`,
      role: item.role,
      label: cleanLabel || item.role,
      selector: item.selector,
    };
    if (item.checked) {
      refEntry.checked = true;
    }
    refs.push(refEntry);
  }

  const refLines = refs.map((entry) => {
    const stateSuffix = entry.checked ? " [checked]" : "";
    return `${entry.ref} ${entry.role} "${entry.label}"${stateSuffix}`;
  });
  const cleanTitle = sanitizeVisibleString(telemetry.title);
  const cleanBody = sanitizeVisibleString(telemetry.visibleText);
  const sections = [
    `URL: ${telemetry.url}`,
    `Title: ${cleanTitle || "(no title)"}`,
    `Interactive (${refs.length}):`,
    refLines.length > 0 ? refLines.join("\n") : "(none)",
    "Content:",
    cleanBody || "(empty)",
  ];

  const fullText = sections.join("\n");
  let boundedText = fullText;
  if (fullText.length > PLAYWRIGHT_CONSTANTS.MAX_BROWSER_SNAPSHOT_CHARS) {
    const sliceLimit =
      PLAYWRIGHT_CONSTANTS.MAX_BROWSER_SNAPSHOT_CHARS - TRUNCATION_SUFFIX.length;
    boundedText = `${fullText.slice(0, sliceLimit)}${TRUNCATION_SUFFIX}`;
  }

  return {
    url: telemetry.url,
    title: cleanTitle,
    text: boundedText,
    refs,
    challenge,
  };
}

/**
 * Extracts sanitized DOM telemetry from an active Playwright Page without returning raw HTML/scripts.
 */
export async function capturePageSnapshot(
  page: Page,
): Promise<CompressedSnapshotResult> {
  const telemetry = await page.evaluate((): PageTelemetryInput => {
    const doc = document;
    const hasPasswordInput = doc.querySelector('input[type="password"]') !== null;
    const hasOtpInput = doc.querySelector('input[autocomplete="one-time-code"]') !== null;
    const bodyClone = doc.body ? (doc.body.cloneNode(true) as HTMLElement) : null;
    if (bodyClone) {
      const noiseNodes = bodyClone.querySelectorAll("script, style, noscript, svg");
      noiseNodes.forEach((node) => node.remove());
    }
    const visibleText = bodyClone ? bodyClone.innerText || bodyClone.textContent || "" : "";

    const candidates = Array.from(
      doc.querySelectorAll(
        [
          "a[href]",
          "button",
          "input",
          "select",
          "textarea",
          '[role="button"]',
          '[role="link"]',
          '[role="radio"]',
          '[role="checkbox"]',
          '[role="switch"]',
          '[role="combobox"]',
          '[role="listbox"]',
          '[role="option"]',
          '[role="tab"]',
          '[role="menuitem"]',
        ].join(", "),
      ),
    );

    const interactiveItems: PageTelemetryInput["interactiveItems"] = [];
    for (const el of candidates) {
      const tag = el.tagName.toLowerCase();
      if (tag === "input" && (el as HTMLInputElement).type === "hidden") continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const htmlEl = el as HTMLElement;
      const inputType = tag === "input" ? (el as HTMLInputElement).type : "";
      let role = el.getAttribute("role") || tag;
      if (!el.getAttribute("role") && (inputType === "radio" || inputType === "checkbox")) {
        role = inputType;
      }

      let labelledByText = "";
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        labelledByText = labelledBy
          .split(/\s+/)
          .map((id) => doc.getElementById(id)?.textContent?.trim() || "")
          .filter(Boolean)
          .join(" ");
      }
      const wrappedLabelText = el.closest("label")?.textContent?.trim() || "";
      const label =
        el.getAttribute("aria-label") ||
        labelledByText ||
        el.getAttribute("placeholder") ||
        htmlEl.innerText ||
        wrappedLabelText ||
        el.getAttribute("data-value") ||
        el.getAttribute("value") ||
        el.getAttribute("name") ||
        el.getAttribute("title") ||
        "";

      const ariaChecked = el.getAttribute("aria-checked");
      const ariaSelected = el.getAttribute("aria-selected");
      const isInputChecked = tag === "input" && Boolean((el as HTMLInputElement).checked);
      const checked =
        isInputChecked || ariaChecked === "true" || ariaSelected === "true";

      let selector = "";
      if (el.id) {
        selector = `#${CSS.escape(el.id)}`;
      } else {
        const parts: string[] = [];
        let current: Element | null = el;
        while (current && current.tagName.toLowerCase() !== "body") {
          if (current.id) {
            parts.unshift(`#${CSS.escape(current.id)}`);
            break;
          }
          const currentTag = current.tagName.toLowerCase();
          const parentEl: HTMLElement | null = current.parentElement;
          if (!parentEl) {
            parts.unshift(currentTag);
            break;
          }
          const sameTagSiblings = Array.from(parentEl.children).filter(
            (child: Element) => child.tagName === current?.tagName,
          );
          const index = sameTagSiblings.indexOf(current) + 1;
          parts.unshift(
            sameTagSiblings.length > 1 ? `${currentTag}:nth-of-type(${index})` : currentTag,
          );
          current = parentEl;
        }
        if (current && current.tagName.toLowerCase() === "body") {
          parts.unshift("body");
        }
        selector = parts.join(" > ");
      }

      interactiveItems.push({
        role,
        label: label.trim(),
        selector,
        checked,
      });
    }

    return {
      url: window.location.href,
      title: doc.title || "",
      hasPasswordInput,
      hasOtpInput,
      visibleText,
      interactiveItems,
    };
  });

  return buildCompressedSnapshot(telemetry);
}
