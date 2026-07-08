import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { githubFetch, type GithubConnectionConfig } from "@/tools/github/utils/github-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "github";

interface GithubRepo {
  full_name: string;
  private: boolean;
  description: string | null;
  language: string | null;
}

interface GithubLabel {
  name: string;
}

interface GithubIssue {
  number: number;
  title: string;
  state: string;
  user: { login: string } | null;
  labels: GithubLabel[];
  pull_request?: unknown; // GitHub trả cả PR qua endpoint issues — dùng field này để lọc bỏ
}

interface CreatedIssue {
  number: number;
  html_url: string;
}

export function registerGithubTools(server: McpServer) {
  // 1. TOOL: LIST REPOSITORIES (khám phá — biết có repo nào trước khi hỏi sâu)
  server.registerTool(
    "list_repositories",
    {
      description:
        "Liệt kê các repository GitHub mà Personal Access Token của user có quyền truy cập (tên đầy đủ dạng owner/repo, mô tả, riêng tư/công khai, ngôn ngữ chính). Dùng khi user hỏi có những repo nào, hoặc cần biết tên chính xác 1 repo trước khi gọi list_issues/create_issue. KHÔNG dùng cho câu hỏi về nội dung issue/PR cụ thể.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_repositories",
      withAuthContext(PROVIDER, async (_args: unknown, config: GithubConnectionConfig | undefined) => {
        const repos = await githubFetch<GithubRepo[]>("/user/repos?per_page=50&sort=updated", config);
        const summary = repos.map((r) => ({
          repo: r.full_name,
          private: r.private,
          description: r.description,
          language: r.language,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: LIST ISSUES (dữ liệu thật — nội dung issue cụ thể của 1 repo)
  server.registerTool(
    "list_issues",
    {
      description:
        "Lấy danh sách issue THẬT (số hiệu, tiêu đề, trạng thái, người tạo, nhãn) của đúng 1 repo. Cần biết chính xác tên repo dạng 'owner/repo' — nếu chưa chắc, gọi list_repositories trước để lấy đúng tên.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo', VD 'octocat/Hello-World'"),
        state: z.enum(["open", "closed", "all"]).optional().describe('Lọc theo trạng thái, mặc định "open"'),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_issues",
      withAuthContext(PROVIDER, async ({ repo, state }: { repo: string; state?: "open" | "closed" | "all" }, config: GithubConnectionConfig | undefined) => {
        const issues = await githubFetch<GithubIssue[]>(
          `/repos/${repo}/issues?state=${state ?? "open"}&per_page=50`,
          config,
        );
        const summary = issues
          .filter((i) => !i.pull_request)
          .map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state,
            author: i.user?.login ?? null,
            labels: i.labels.map((l) => l.name),
          }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 3. TOOL: CREATE ISSUE (hành động — thay đổi dữ liệu thật trên GitHub)
  server.registerTool(
    "create_issue",
    {
      description:
        "Tạo 1 issue mới trong đúng 1 repo GitHub. Đây là hành động THAY ĐỔI dữ liệu thật trên GitHub, không phải chỉ đọc — chỉ dùng khi user rõ ràng muốn tạo issue, không tự ý tạo khi chỉ đang hỏi thông tin.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        title: z.string().describe("Tiêu đề issue"),
        body: z.string().optional().describe("Nội dung mô tả issue (Markdown)"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "create_issue",
      withAuthContext(PROVIDER, async ({ repo, title, body }: { repo: string; title: string; body?: string }, config: GithubConnectionConfig | undefined) => {
        const issue = await githubFetch<CreatedIssue>(`/repos/${repo}/issues`, config, {
          method: "POST",
          body: JSON.stringify({ title, body }),
        });
        return {
          content: [{ type: "text" as const, text: `Đã tạo issue #${issue.number} trong ${repo}: ${issue.html_url}` }],
        };
      }),
    ),
  );

  // 4. RESOURCE: REPOSITORIES
  server.registerResource(
    "github-repositories",
    "resource://github/repositories",
    { description: "List of accessible GitHub repositories", mimeType: "application/json" },
    withAuthContext(PROVIDER, async (_uri: URL, config: GithubConnectionConfig | undefined) => {
      const repos = await githubFetch<GithubRepo[]>("/user/repos?per_page=50&sort=updated", config);
      const summary = repos.map((r) => ({
        repo: r.full_name,
        private: r.private,
        description: r.description,
        language: r.language,
      }));
      return {
        contents: [{ uri: "resource://github/repositories", mimeType: "application/json", text: JSON.stringify(summary, null, 2) }]
      };
    })
  );

  // 5. PROMPT: REVIEW PR
  server.registerPrompt(
    "review_pr",
    {
      description: "Standard operating procedure for reviewing a Pull Request",
      argsSchema: {
        repo: z.string().describe("Repository name in owner/repo format")
      }
    },
    ({ repo }) => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `Please fetch the open pull requests for ${repo} and review the code for the latest one. Focus on security, performance, and best practices.`
          }
        }]
      };
    }
  );
}
