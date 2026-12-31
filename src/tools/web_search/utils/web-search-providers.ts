import {
  RETRYABLE_HTTP_STATUS_CODES,
  ToolExecutionError,
  ValidationError,
} from "@/core/errors.js";

export type WebSearchProviderId = "serper" | "tavily" | "brave";
export type WebSearchTopic = "general" | "news";
export type WebSearchTimeRange = "day" | "week" | "month" | "year";

export interface WebSearchParams {
  query: string;
  maxResults: number;
  topic: WebSearchTopic;
  timeRange?: WebSearchTimeRange;
  country?: string;
  language?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
  source?: string;
}

export interface WebSearchResponse {
  provider: WebSearchProviderId;
  query: string;
  topic: WebSearchTopic;
  answer?: string;
  results: WebSearchResultItem[];
}

export interface IWebSearchProvider {
  readonly id: WebSearchProviderId;
  readonly envKey: string;
  isConfigured(): boolean;
  search(params: WebSearchParams, signal: AbortSignal): Promise<WebSearchResponse>;
}

const MAX_SNIPPET_CHARS = 500;
const SERPER_TBS_BY_RANGE: Readonly<Record<WebSearchTimeRange, string>> = {
  day: "qdr:d",
  week: "qdr:w",
  month: "qdr:m",
  year: "qdr:y",
};
const BRAVE_FRESHNESS_BY_RANGE: Readonly<Record<WebSearchTimeRange, string>> = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
};

function readTrimmedEnv(key: string): string {
  return process.env[key]?.trim() ?? "";
}

function truncateText(value: unknown, maxChars = MAX_SNIPPET_CHARS): string {
  if (typeof value !== "string") return "";
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

async function fetchJsonOrThrow(
  url: string,
  init: RequestInit,
  providerId: WebSearchProviderId,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ToolExecutionError(
      "web_search",
      `Không thể kết nối tới dịch vụ tìm kiếm (${providerId}): ${message}`,
      { provider: providerId },
      true,
    );
  }

  if (!res.ok) {
    const retryable = RETRYABLE_HTTP_STATUS_CODES.has(res.status);
    let bodyPreview = "";
    try {
      bodyPreview = truncateText(await res.text(), 200);
    } catch {
      bodyPreview = "";
    }
    throw new ToolExecutionError(
      "web_search",
      `Dịch vụ tìm kiếm ${providerId} trả lỗi HTTP ${res.status}${bodyPreview ? `: ${bodyPreview}` : ""}`,
      { provider: providerId, status: res.status },
      retryable,
    );
  }

  const parsed: unknown = await res.json();
  const obj = toRecord(parsed);
  if (!obj) {
    throw new ToolExecutionError(
      "web_search",
      `Phản hồi từ ${providerId} không phải JSON object hợp lệ.`,
      { provider: providerId },
      false,
    );
  }
  return obj;
}

function extractSerperAnswer(data: Record<string, unknown>): string | undefined {
  const answerBox = toRecord(data.answerBox);
  const directAnswer =
    truncateText(answerBox?.answer) ||
    truncateText(answerBox?.snippet) ||
    truncateText(toRecord(data.knowledgeGraph)?.description);
  return directAnswer || undefined;
}

const serperWebSearchProvider: IWebSearchProvider = {
  id: "serper",
  envKey: "SERPER_API_KEY",
  isConfigured: () => Boolean(readTrimmedEnv("SERPER_API_KEY")),
  async search(params, signal): Promise<WebSearchResponse> {
    const apiKey = readTrimmedEnv("SERPER_API_KEY");
    const endpoint =
      params.topic === "news"
        ? "https://google.serper.dev/news"
        : "https://google.serper.dev/search";

    const payload: Record<string, unknown> = {
      q: params.query,
      num: params.maxResults,
      gl: (params.country || "vn").toLowerCase(),
      hl: (params.language || "vi").toLowerCase(),
    };
    if (params.timeRange) {
      payload.tbs = SERPER_TBS_BY_RANGE[params.timeRange];
    }

    const data = await fetchJsonOrThrow(
      endpoint,
      {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      },
      "serper",
    );

    const rawList = params.topic === "news" ? data.news : data.organic;
    const rows = Array.isArray(rawList) ? rawList : [];
    const results: WebSearchResultItem[] = [];
    for (const rawItem of rows) {
      const item = toRecord(rawItem);
      const url = typeof item?.link === "string" ? item.link.trim() : "";
      const title = truncateText(item?.title, 200);
      if (!url || !title) continue;
      const entry: WebSearchResultItem = {
        title,
        url,
        snippet: truncateText(item?.snippet),
      };
      const dateStr = truncateText(item?.date, 60);
      if (dateStr) entry.publishedDate = dateStr;
      const sourceStr = truncateText(item?.source, 80);
      if (sourceStr) entry.source = sourceStr;
      results.push(entry);
      if (results.length >= params.maxResults) break;
    }

    const answer = extractSerperAnswer(data);
    return {
      provider: "serper",
      query: params.query,
      topic: params.topic,
      ...(answer ? { answer } : {}),
      results,
    };
  },
};

const tavilyWebSearchProvider: IWebSearchProvider = {
  id: "tavily",
  envKey: "TAVILY_API_KEY",
  isConfigured: () => Boolean(readTrimmedEnv("TAVILY_API_KEY")),
  async search(params, signal): Promise<WebSearchResponse> {
    const apiKey = readTrimmedEnv("TAVILY_API_KEY");
    const payload: Record<string, unknown> = {
      api_key: apiKey,
      query: params.query,
      topic: params.topic,
      max_results: params.maxResults,
      include_answer: true,
    };
    if (params.timeRange) {
      payload.time_range = params.timeRange;
    }

    const data = await fetchJsonOrThrow(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      },
      "tavily",
    );

    const rows = Array.isArray(data.results) ? data.results : [];
    const results: WebSearchResultItem[] = [];
    for (const rawItem of rows) {
      const item = toRecord(rawItem);
      const url = typeof item?.url === "string" ? item.url.trim() : "";
      const title = truncateText(item?.title, 200);
      if (!url || !title) continue;
      const entry: WebSearchResultItem = {
        title,
        url,
        snippet: truncateText(item?.content),
      };
      const dateStr = truncateText(item?.published_date, 60);
      if (dateStr) entry.publishedDate = dateStr;
      results.push(entry);
      if (results.length >= params.maxResults) break;
    }

    const answer = truncateText(data.answer, 800) || undefined;
    return {
      provider: "tavily",
      query: params.query,
      topic: params.topic,
      ...(answer ? { answer } : {}),
      results,
    };
  },
};

const braveWebSearchProvider: IWebSearchProvider = {
  id: "brave",
  envKey: "BRAVE_SEARCH_API_KEY",
  isConfigured: () => Boolean(readTrimmedEnv("BRAVE_SEARCH_API_KEY")),
  async search(params, signal): Promise<WebSearchResponse> {
    const apiKey = readTrimmedEnv("BRAVE_SEARCH_API_KEY");
    const baseUrl =
      params.topic === "news"
        ? "https://api.search.brave.com/res/v1/news/search"
        : "https://api.search.brave.com/res/v1/web/search";

    const url = new URL(baseUrl);
    url.searchParams.set("q", params.query);
    url.searchParams.set("count", String(params.maxResults));
    if (params.country) {
      url.searchParams.set("country", params.country.toUpperCase());
    }
    if (params.timeRange) {
      url.searchParams.set("freshness", BRAVE_FRESHNESS_BY_RANGE[params.timeRange]);
    }

    const data = await fetchJsonOrThrow(
      url.toString(),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
        signal,
      },
      "brave",
    );

    const webObj = toRecord(data.web);
    const rawList = params.topic === "news" ? data.results : webObj?.results;
    const rows = Array.isArray(rawList) ? rawList : [];
    const results: WebSearchResultItem[] = [];
    for (const rawItem of rows) {
      const item = toRecord(rawItem);
      const itemUrl = typeof item?.url === "string" ? item.url.trim() : "";
      const title = truncateText(item?.title, 200);
      if (!itemUrl || !title) continue;
      const entry: WebSearchResultItem = {
        title,
        url: itemUrl,
        snippet: truncateText(item?.description),
      };
      const age = truncateText(item?.age || item?.page_age, 60);
      if (age) entry.publishedDate = age;
      results.push(entry);
      if (results.length >= params.maxResults) break;
    }

    return {
      provider: "brave",
      query: params.query,
      topic: params.topic,
      results,
    };
  },
};

export const WEB_SEARCH_PROVIDERS: readonly IWebSearchProvider[] = [
  serperWebSearchProvider,
  tavilyWebSearchProvider,
  braveWebSearchProvider,
];

const WEB_SEARCH_PROVIDER_MAP: Readonly<Record<string, IWebSearchProvider>> =
  Object.fromEntries(WEB_SEARCH_PROVIDERS.map((provider) => [provider.id, provider]));

export function resolveWebSearchProvider(): IWebSearchProvider {
  const preferred = readTrimmedEnv("WEB_SEARCH_PROVIDER").toLowerCase();
  if (preferred) {
    const provider = WEB_SEARCH_PROVIDER_MAP[preferred];
    if (!provider) {
      throw new ValidationError(
        `WEB_SEARCH_PROVIDER="${preferred}" không hợp lệ. Chỉ hỗ trợ: serper, tavily, brave.`,
      );
    }
    if (!provider.isConfigured()) {
      throw new ValidationError(
        `Thiếu biến môi trường ${provider.envKey} cho nhà cung cấp tìm kiếm "${provider.id}".`,
      );
    }
    return provider;
  }

  for (const provider of WEB_SEARCH_PROVIDERS) {
    if (provider.isConfigured()) {
      return provider;
    }
  }

  throw new ValidationError(
    "Chưa cấu hình API key cho công cụ web_search trên mcp_server. Vui lòng thiết lập một trong các biến môi trường: SERPER_API_KEY (Google Search), TAVILY_API_KEY, hoặc BRAVE_SEARCH_API_KEY.",
  );
}
