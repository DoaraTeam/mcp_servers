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
  stargazers_count: number;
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

interface GithubCommit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } | null };
  html_url: string;
}

interface GithubPullRequest {
  number: number;
  title: string;
  state: string;
  user: { login: string } | null;
  created_at: string;
  merged_at: string | null;
  html_url: string;
}

interface GithubComment {
  html_url: string;
}

interface GithubPullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string; // unified diff — GitHub bỏ field này nếu file quá lớn (binary/vượt giới hạn)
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
          stars: r.stargazers_count,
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

  // 4. TOOL: LIST COMMITS (dữ liệu thật — lịch sử commit của 1 repo/branch)
  server.registerTool(
    "list_commits",
    {
      description:
        "Lấy danh sách commit THẬT (sha, message, tác giả, thời gian) của 1 repo, mới nhất trước. Dùng khi user hỏi commit mới nhất/gần đây là gì. Cần biết chính xác tên repo dạng 'owner/repo' — nếu chưa chắc, gọi list_repositories trước.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        limit: z.number().int().min(1).max(100).optional().describe("Số commit tối đa, mặc định 10"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_commits",
      withAuthContext(PROVIDER, async ({ repo, limit }: { repo: string; limit?: number }, config: GithubConnectionConfig | undefined) => {
        const commits = await githubFetch<GithubCommit[]>(`/repos/${repo}/commits?per_page=${limit ?? 10}`, config);
        const summary = commits.map((c) => ({
          sha: c.sha.slice(0, 7),
          message: c.commit.message,
          author: c.commit.author?.name ?? null,
          date: c.commit.author?.date ?? null,
          url: c.html_url,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 5. TOOL: LIST PULL REQUESTS (dữ liệu thật — bao gồm PR đã merge, để đếm/lọc theo thời gian)
  server.registerTool(
    "list_pull_requests",
    {
      description:
        "Lấy danh sách pull request THẬT (số hiệu, tiêu đề, trạng thái, có merge chưa, thời điểm tạo/merge) của 1 repo. Dùng khi user hỏi về PR đã merge/đang mở — TỰ lọc theo thời gian (VD 'tuần này') dựa vào merged_at/created_at trả về, tool này không tự lọc theo ngày. Cần biết chính xác tên repo dạng 'owner/repo'.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        state: z.enum(["open", "closed", "all"]).optional().describe('Lọc theo trạng thái, mặc định "all" (PR đã merge nằm trong "closed")'),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_pull_requests",
      withAuthContext(PROVIDER, async ({ repo, state }: { repo: string; state?: "open" | "closed" | "all" }, config: GithubConnectionConfig | undefined) => {
        const prs = await githubFetch<GithubPullRequest[]>(
          `/repos/${repo}/pulls?state=${state ?? "all"}&per_page=100`,
          config,
        );
        const summary = prs.map((p) => ({
          number: p.number,
          title: p.title,
          state: p.state,
          merged: p.merged_at !== null,
          author: p.user?.login ?? null,
          createdAt: p.created_at,
          mergedAt: p.merged_at,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 6. TOOL: CLOSE ISSUE (hành động — GitHub REST API KHÔNG hỗ trợ xoá vĩnh
  // viễn issue (chỉ có qua GraphQL với quyền admin) — "close" là hành động
  // tương đương ĐÚNG THẬT trên GitHub cho ý định "xử lý xong/gỡ bỏ 1 issue",
  // không giả vờ có tool "delete_issue" trong khi API không cho phép.)
  server.registerTool(
    "close_issue",
    {
      description:
        "Đóng 1 issue trong 1 repo GitHub (GitHub REST API không hỗ trợ xoá vĩnh viễn issue — đóng là hành động tương đương đúng với khả năng thật của GitHub). Đây là hành động THAY ĐỔI dữ liệu thật — chỉ dùng khi user rõ ràng muốn đóng/xoá issue.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        issueNumber: z.number().int().describe("Số hiệu issue cần đóng"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "close_issue",
      withAuthContext(PROVIDER, async ({ repo, issueNumber }: { repo: string; issueNumber: number }, config: GithubConnectionConfig | undefined) => {
        await githubFetch(`/repos/${repo}/issues/${issueNumber}`, config, {
          method: "PATCH",
          body: JSON.stringify({ state: "closed" }),
        });
        return { content: [{ type: "text" as const, text: `Đã đóng issue #${issueNumber} trong ${repo}` }] };
      }),
    ),
  );

  // 7. TOOL: ADD ISSUE COMMENT (hành động — GitHub dùng CHUNG 1 API comment
  // cho cả issue và PR, issueNumber ở đây có thể là số hiệu PR cũng được)
  server.registerTool(
    "add_issue_comment",
    {
      description:
        "Thêm 1 bình luận vào issue hoặc pull request (GitHub dùng chung endpoint cho cả 2 — issueNumber truyền vào có thể là số hiệu PR). Đây là hành động THAY ĐỔI dữ liệu thật — chỉ dùng khi user rõ ràng muốn bình luận/trả lời.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        issueNumber: z.number().int().describe("Số hiệu issue hoặc pull request cần bình luận"),
        body: z.string().describe("Nội dung bình luận (Markdown)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "add_issue_comment",
      withAuthContext(
        PROVIDER,
        async ({ repo, issueNumber, body }: { repo: string; issueNumber: number; body: string }, config: GithubConnectionConfig | undefined) => {
          const comment = await githubFetch<GithubComment>(`/repos/${repo}/issues/${issueNumber}/comments`, config, {
            method: "POST",
            body: JSON.stringify({ body }),
          });
          return { content: [{ type: "text" as const, text: `Đã bình luận vào #${issueNumber} trong ${repo}: ${comment.html_url}` }] };
        },
      ),
    ),
  );

  // 8. TOOL: GET PULL REQUEST FILES (dữ liệu thật — diff từng file, cần cho
  // review_pr prompt bên dưới thật sự đọc được code, không chỉ gợi ý suông)
  server.registerTool(
    "get_pull_request_files",
    {
      description:
        "Lấy danh sách file đã đổi trong 1 pull request, kèm diff dạng unified (patch) của từng file — dùng để ĐỌC CODE THẬT khi review PR. Cần biết chính xác tên repo dạng 'owner/repo' và số hiệu PR — nếu chưa chắc số hiệu, gọi list_pull_requests trước.",
      inputSchema: {
        repo: z.string().describe("Tên repo đầy đủ dạng 'owner/repo'"),
        pullNumber: z.number().int().describe("Số hiệu pull request"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_pull_request_files",
      withAuthContext(PROVIDER, async ({ repo, pullNumber }: { repo: string; pullNumber: number }, config: GithubConnectionConfig | undefined) => {
        const files = await githubFetch<GithubPullRequestFile[]>(`/repos/${repo}/pulls/${pullNumber}/files?per_page=100`, config);
        const summary = files.map((f) => ({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          changes: f.changes,
          patch: f.patch ?? "(không có diff — file binary hoặc quá lớn)",
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 9. RESOURCE: REPOSITORIES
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
        stars: r.stargazers_count,
      }));
      return {
        contents: [{ uri: "resource://github/repositories", mimeType: "application/json", text: JSON.stringify(summary, null, 2) }]
      };
    })
  );

  // 10. PROMPT: REVIEW PR — trước đây gợi ý "review code" nhưng KHÔNG có tool
  // nào đọc được diff thật (chỉ list_pull_requests biết metadata) nên vô
  // dụng trên thực tế; giờ trỏ đúng get_pull_request_files (mục 8).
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
            text: `Please use list_pull_requests to find the latest open pull request for ${repo}, then use get_pull_request_files to read its actual diff and review the code. Focus on security, performance, and best practices.`
          }
        }]
      };
    }
  );
}
