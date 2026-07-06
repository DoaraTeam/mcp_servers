import { AuthenticationError } from "@/core/errors.js";

/** Config mcp-auth trả về cho provider "github" — provider này là OAuth
 * (mcp_auth/src/constants/providers.ts), nên field quan tâm là access_token
 * đã decrypt (mcp-auth tự refresh trước khi trả về). `GITHUB_PAT` chỉ là
 * fallback cho dev local (raw PAT vẫn dùng được như Bearer token bình thường). */
export interface GithubConnectionConfig {
  access_token?: string;
  scope?: string | null;
}

const GITHUB_API_BASE = "https://api.github.com";

function resolveToken(override?: GithubConnectionConfig): string {
  const token = override?.access_token ?? process.env.GITHUB_PAT;
  if (!token) {
    throw new AuthenticationError("Chưa kết nối GitHub. Vào Settings để kết nối trước.");
  }
  return token;
}

/** Gọi thẳng GitHub REST API — không cần SDK riêng (Octokit), fetch native đủ dùng
 * cho vài endpoint đơn giản. Lỗi ném ra dạng Error thường, `withErrorHandling`
 * ở tầng tool sẽ tự bọc + gắn đúng tên tool khi log/trả về LLM. */
export async function githubFetch<T = unknown>(
  path: string,
  config: GithubConnectionConfig | undefined,
  init: RequestInit = {},
): Promise<T> {
  const token = resolveToken(config);

  const res = await fetch(`${GITHUB_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API trả lỗi ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  return (await res.json()) as T;
}
