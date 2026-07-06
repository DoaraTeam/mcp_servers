# mcp_server (Multi-domain MCP Agent Server)

MCP (Model Context Protocol) server cung cấp bộ tool để 1 LLM (Gemini, Claude...) tự khám phá và thao tác trên nhiều hệ thống (SQL Server, GitHub...) thông qua chuẩn MCP thay vì tự viết tích hợp riêng cho từng LLM.

**1 process phục vụ NHIỀU domain** — mỗi domain (`sql_server`, `github`...) là 1 thư mục trong `src/tools/`, mount ở path riêng (`/mcp/sql_server`, `/mcp/github`) trong cùng 1 server. Thêm domain mới **không tạo repo/service riêng** — chỉ thêm thư mục tool + 1 dòng đăng ký trong `src/index.ts` (xem [Thêm domain mới](#thêm-domain-mới)).

Server này **không tự giữ credential của người dùng** — mỗi lần chạy tool, nó tự gọi [`mcp_auth`](../mcp_auth) để lấy credential thật theo `owner_id` của người gọi. Đây là điểm quan trọng nhất cần hiểu trước khi đọc code, xem [Xác thực & credential](#xác-thực--credential) bên dưới.

## Cài đặt

```bash
npm install
cp .env.example .env   # xem mẫu ở phần Biến môi trường bên dưới
npm run dev             # chạy bằng tsx, có hot reload
```

```bash
npm run build   # tsc → dist/
npm start        # chạy bản build
```

## Biến môi trường

```bash
# DB mặc định — chỉ dùng khi KHÔNG có owner nào connect qua mcp_auth
# (VD lúc dev local, test nhanh không qua flow credential thật)
DB_SERVER=localhost
DB_USER=sa
DB_PASSWORD=123456Aa
DB_NAME=AgentSampleDB
DB_PORT=1433

# Fallback PAT cho domain github — tương tự, chỉ dùng khi test local không
# qua mcp_auth.
GITHUB_PAT=

# mcp_auth lưu credential theo khoá (appId, ownerId, provider) — PHẢI dùng
# ĐÚNG client_id/client_secret mà slack-be dùng để submit credential (app
# "slack-be" trong mcp_auth). KHÔNG tự đăng ký 1 app "mcp_server" riêng —
# app khác nhau sẽ không nhìn thấy credential của nhau, dẫn tới luôn báo
# "chưa kết nối" dù Settings hiện đã kết nối.
MCP_AUTH_BASE_URL=
MCP_AUTH_CLIENT_ID=
MCP_AUTH_CLIENT_SECRET=

# Shared secret giữa slack-be <-> mcp_server — chặn ai đó gọi thẳng /mcp từ
# ngoài mà không qua slack-be (tránh mạo danh owner_id người khác). PHẢI
# giống hệt giá trị MCP_SERVER_INTERNAL_API_KEY bên slack-be.
MCP_SERVER_INTERNAL_API_KEY=

# debug | info (mặc định) | warn | error | fatal — pino log level
LOG_LEVEL=info
```

## Kiến trúc

```
src/
  index.ts                       # bootstrap — khai domain nào chạy (AgentMap), chọn transport, start server
  core/
    types.ts                     # ProviderConfig, McpServerInstance, ToolDefinition
    logger.ts                    # pino logger — createLogger({module}) cho từng file
    errors.ts                    # McpError + subclass, withErrorHandling() wrapper (log start/complete/error mỗi tool)
    with-auth-context.ts         # withAuthContext<TArgs,TResult,TConfig>() — tự inject credential vào tool handler, generic theo domain
    mcp-auth-client.ts           # gọi mcp_auth lấy credential theo (ownerId, provider), cache 5', generic theo domain
    streamable_http_standard/    # transport dùng thật (slack-be dùng cái này) — mount NHIỀU domain theo path /mcp/{domain}
    http_standard/                # transport REST thường — chỉ để test bằng Postman, 1 domain/lần chạy
    stdio_standard/               # transport stdio — dùng với mcp-inspector, Cursor, Windsurf, 1 domain/lần chạy
  tools/
    sql_server/
      sql_server.ts               # đăng ký 6 tool SQL Server
      utils/db.ts                  # pool connection, cache theo hash config
    github/
      github.ts                   # đăng ký 3 tool GitHub (list_repositories, list_issues, create_issue)
      utils/github-client.ts       # fetch wrapper (Bearer OAuth access_token), không cần Octokit
    google_sheets/
      google_sheets.ts             # đăng ký 4 tool Google Sheets (get_spreadsheet_info, read/write/append_sheet_values)
      utils/google-sheets-client.ts # fetch wrapper (Bearer OAuth access_token), không cần googleapis
    google_docs/
      google_docs.ts               # đăng ký 3 tool Google Docs (get_document_content, append/replace_document_text)
      utils/google-docs-client.ts  # fetch wrapper (Bearer OAuth access_token), không cần googleapis
    google_mail/
      google_mail.ts                # đăng ký 3 tool Gmail (list_emails, read_email, send_email)
      utils/google-mail-client.ts   # fetch wrapper + base64url helpers (Bearer OAuth access_token)
    google_drive/
      google_drive.ts               # đăng ký 3 tool Drive (list_drive_files, get_drive_file_content, upload_text_file)
      utils/google-drive-client.ts  # fetch wrapper + multipart upload (Bearer OAuth access_token)
    slack/
      slack.ts                      # đăng ký 4 tool Slack (list_channels, search_messages, read_channel_messages, send_message)
      utils/slack-client.ts         # fetch wrapper (Bearer OAuth user token xoxp-), tự check field ok/error riêng của Slack
  scripts/seed.ts                 # seed dữ liệu mẫu cho DB test (sql_server)
```

### Transport nào dùng khi nào

Chỉnh trong `src/index.ts` (uncomment 1 trong 3 khối):

| Transport | Dùng khi | Có auth theo owner không? | Nhiều domain cùng lúc? |
|---|---|---|---|
| `createStreamableHttpServer` | **Production** — slack-be gọi qua đây | Có — bắt buộc `X-Internal-Api-Key` + `X-Owner-Id` | Có — mount theo path `/mcp/{domain}` |
| `createHttpMcpServer` | Test tay bằng Postman | Không | Không — 1 domain/lần chạy |
| `createStdioMcpServer` | Gắn vào mcp-inspector / Cursor / Windsurf để dev/debug tool | Không (dùng thẳng `.env` mặc định) | Không — 1 domain/lần chạy |

Chỉ transport Streamable HTTP có middleware xác thực + inject owner context + routing nhiều domain — 2 transport còn lại chỉ để dev cục bộ 1 domain, không có khái niệm nhiều owner.

## Xác thực & credential

Đây là phần khác biệt nhất so với 1 MCP server thông thường — **mỗi user dùng credential riêng của họ** cho từng domain (SQL Server connection, GitHub/Google OAuth token...), server không hardcode 1 giá trị chung.

```
slack-be                          mcp_server                         mcp_auth
   │  POST /mcp/{domain}             │                                   │
   │  Header:                        │                                   │
   │   X-Internal-Api-Key: <secret>  │                                   │
   │   X-Owner-Id: <userId>          │                                   │
   ├─────────────────────────────────▶                                   │
   │                        middleware xác thực secret,                  │
   │                        gắn ownerId vào AuthInfo.extra                │
   │                        route theo :domain (sql_server/github/...)   │
   │                                  │                                   │
   │                        tool handler chạy, withAuthContext()          │
   │                        đọc ownerId từ AuthInfo (KHÔNG phải args)     │
   │                                  │  GET /credentials/{domain}         │
   │                                  │  /by-owner?owner_id=...           │
   │                                  │  (Basic auth — dùng chung client_id│
   │                                  │  /secret app "slack-be" trong     │
   │                                  │  mcp_auth, không phải app riêng)  │
   │                                  ├───────────────────────────────────▶
   │                                  │        trả về connectionConfig    │
   │                                  ◀───────────────────────────────────┤
   │                        cache 5 phút theo (ownerId, domain)           │
   │                        → dùng config đó gọi hệ thống thật             │
```

**Vì sao `ownerId` không nằm trong tool arguments?** MCP SDK tự validate/strip mọi field không khai báo trong `inputSchema` của tool — nếu nhét `ownerId` vào args thì (a) nó sẽ bị strip mất nếu không khai báo, và (b) nếu khai báo thì LLM sẽ *thấy* field đó trong function-calling schema, có thể tự ý điền linh tinh. Giải pháp: gắn `ownerId` vào `AuthInfo.extra` (extension point chính thức của MCP SDK) qua middleware ở tầng transport — tool handler đọc qua tham số `extra`, hoàn toàn tách biệt khỏi `args` mà LLM nhìn thấy.

**mcp_server hoàn toàn không lưu trữ credential nào** — mỗi lần cần, nó tự hỏi `mcp_auth` bằng **đúng `client_id`/`client_secret` mà `slack-be` dùng** (vì mcp_auth lưu credential theo `(appId, ownerId, provider)` — app khác nhau sẽ không thấy credential của nhau), cache kết quả trong RAM 5 phút rồi bỏ. Không có credential nào persist ở phía server này.

**Không có `X-Owner-Id`** (gọi trực tiếp, không qua slack-be, hoặc thiếu `X-Internal-Api-Key`)? Middleware trả `401` ngay ở tầng HTTP, tool handler không bao giờ chạy tới.

## Tool đang có

### Domain `sql_server`

Tất cả tool dưới đây đều tự động lấy `connectionConfig` qua `withAuthContext` — không cần (và không thể) truyền tay.

| Tool | Input | Mô tả |
|---|---|---|
| `get_database_schema` | *(không có)* | Liệt kê toàn bộ bảng + cột + kiểu dữ liệu |
| `get_stored_procedures` | *(không có)* | Liệt kê stored procedure + tham số |
| `get_triggers` | *(không có)* | Liệt kê trigger + bảng + loại event |
| `execute_read_only_query` | `query: string` | Chạy `SELECT` — chặn nếu có `INSERT/UPDATE/DELETE/DROP/ALTER/EXEC`, chặn multi-statement (`;`), chặn `GRANT/REVOKE/DENY` |
| `execute_write_query` | `query: string` | Chạy `INSERT/UPDATE/DELETE` — chặn DDL/DCL/EXEC, chặn multi-statement |
| `execute_stored_procedure` | `query: string` | Chạy `EXEC proc_name @param=...` — chặn stored procedure hệ thống nguy hiểm (`xp_cmdshell`, `sp_configure`, `sp_OACreate`...) |

Mọi query đều giới hạn số dòng trả về (`maxRows`, mặc định 50) để không tràn context của LLM.

### Domain `github`

Credential: OAuth access_token (đã khai sẵn trong `mcp_auth/src/constants/providers.ts`, type `oauth`, scopes `repo, read:org, read:user, user:email, notifications, workflow`) — mcp-auth tự refresh trước khi trả về.

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `list_repositories` | Khám phá | *(không có)* | Liệt kê repo user có quyền truy cập |
| `list_issues` | Dữ liệu thật | `repo: string`, `state?: 'open'\|'closed'\|'all'` | Issue thật của 1 repo cụ thể (`owner/repo`) |
| `create_issue` | Hành động | `repo: string`, `title: string`, `body?: string` | Tạo issue mới — thay đổi dữ liệu thật trên GitHub |

### Domain `google_sheets`

Credential: OAuth access_token (provider `google_sheets` trong `mcp_auth`, type `oauth`).

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `get_spreadsheet_info` | Khám phá | `spreadsheetId: string` | Tên spreadsheet + danh sách tab (tên, sheetId, số dòng/cột) |
| `read_sheet_values` | Dữ liệu thật | `spreadsheetId: string`, `range: string` | Đọc giá trị 1 vùng ô (A1 notation) |
| `write_sheet_values` | Hành động | `spreadsheetId: string`, `range: string`, `values: (string\|number\|boolean)[][]` | Ghi đè giá trị lên 1 vùng ô |
| `append_sheet_values` | Hành động | `spreadsheetId: string`, `range: string`, `values: (string\|number\|boolean)[][]` | Thêm dòng mới vào cuối, không ghi đè dữ liệu cũ |

### Domain `google_docs`

Credential: OAuth access_token (provider `google_docs` trong `mcp_auth`, type `oauth`).

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `get_document_content` | Khám phá + đọc | `documentId: string` | Toàn bộ nội dung text của document |
| `append_document_text` | Hành động | `documentId: string`, `text: string` | Thêm text vào cuối document, không xoá nội dung cũ |
| `replace_document_text` | Hành động | `documentId: string`, `searchText: string`, `replaceText: string`, `matchCase?: boolean` | Tìm & thay thế tất cả chỗ khớp |

### Domain `google_mail`

Credential: OAuth access_token (provider `google_mail` trong `mcp_auth`, type `oauth`).

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `list_emails` | Khám phá | `query?: string`, `maxResults?: number` | Tìm/liệt kê email theo cú pháp tìm kiếm Gmail — người gửi, tiêu đề, ngày, preview |
| `read_email` | Dữ liệu thật | `messageId: string` | Nội dung đầy đủ 1 email (headers + body text) |
| `send_email` | Hành động | `to: string`, `subject: string`, `body: string`, `cc?: string` | Gửi email thật thay mặt user |

### Domain `google_drive`

Credential: OAuth access_token (provider `google_drive` trong `mcp_auth`, type `oauth`).

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `list_drive_files` | Khám phá | `query?: string`, `maxResults?: number` | Tìm/liệt kê file (tên, mimeType, thời gian sửa, link) |
| `get_drive_file_content` | Dữ liệu thật | `fileId: string` | Nội dung text — Google Docs/Sheets tự export, file thường tải trực tiếp; file quá lớn/nhị phân chỉ trả metadata + link |
| `upload_text_file` | Hành động | `name: string`, `content: string`, `folderId?: string` | Tạo file text mới trên Drive |

### Domain `slack`

Credential: OAuth access_token — user token `xoxp-` (provider `slack` trong `mcp_auth`, type `oauth`, `user_scope`). Slack luôn trả HTTP 200 kể cả khi lỗi — `slackFetch` tự kiểm tra field `ok`/`error` trong body.

| Tool | Loại | Input | Mô tả |
|---|---|---|---|
| `list_channels` | Khám phá | `limit?: number` | Liệt kê channel (public + private) user có quyền xem — tên, ID, riêng tư/công khai, số thành viên |
| `search_messages` | Khám phá | `query: string`, `count?: number` | Tìm message theo cú pháp tìm kiếm Slack xuyên toàn workspace |
| `read_channel_messages` | Dữ liệu thật | `channelId: string`, `limit?: number` | Lịch sử tin nhắn thật của đúng 1 channel |
| `send_message` | Hành động | `channelId: string`, `text: string`, `threadTs?: string` | Gửi tin nhắn thật vào channel/DM, hỗ trợ reply thread |

## Thêm domain mới

1. Tạo thư mục `src/tools/<domain>/`, viết hàm `register<X>Tools(server: McpServer)` theo mẫu `sql_server.ts`/`github.ts`.
2. Nếu tool cần credential theo owner, định nghĩa 1 type config riêng cho domain (VD `GithubConnectionConfig`) và bọc handler bằng `withAuthContext<Args, Result, YourConfigType>(domainName, handler)` — `handler` nhận `(args, connectionConfig)`. Chú ý: phải annotate rõ type `connectionConfig` ở call site (TypeScript không tự suy luận generic từ handler không có type annotation).
3. Thêm domain vào `AgentMap` trong `src/index.ts`: `{ ...agents, <domain>: register<X>Tools }`.
4. `<domain>` phải khớp đúng `provider_id` đã khai trong `mcp_auth/src/constants/providers.ts` (để `getAuthContextByProvider`/Settings FE nhận diện đúng).
5. Bên `slack-be`: thêm entry vào `AGENT_REGISTRY` với `endpoint: http://mcp_server:<port>/mcp/<domain>`. Không cần sửa gì khác — `McpClientService.getTools()` tự discover tool qua `listTools()` (cache 5 phút).

**Không tạo repo/service mới cho domain nhỏ** — chỉ tách repo riêng khi domain đó cần dependency/runtime khác biệt hẳn (VD cần 1 binary/SDK nặng, ngôn ngữ khác) hoặc cần scale độc lập.

## Connection pooling (domain `sql_server`)

`tools/sql_server/utils/db.ts` cache 1 connection pool cho mỗi config khác nhau (hash SHA-256 của config) — nhiều owner dùng SQL Server khác nhau sẽ có pool riêng, owner dùng chung 1 config (hiếm khi, VD demo) thì dùng chung pool. Domain `github` không cần pooling (REST API stateless, mỗi call tự mang token).
