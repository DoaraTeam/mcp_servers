import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { notionFetch, type NotionConnectionConfig } from "@/tools/notion/utils/notion-client.js";
import { ValidationError, withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "notion";

interface NotionRichText {
  plain_text?: string;
}

interface NotionTitleProperty {
  type?: string;
  title?: NotionRichText[];
}

interface NotionPage {
  id: string;
  url?: string;
  object?: string;
  properties?: Record<string, NotionTitleProperty>;
}

interface NotionSearchResponse {
  results: NotionPage[];
}

interface NotionBlock {
  id: string;
  type: string;
  [key: string]: unknown;
}

interface NotionBlockChildrenResponse {
  results: NotionBlock[];
}

interface NotionDatabaseQueryResponse {
  results: NotionPage[];
}

interface NotionPropertyValue {
  type?: string;
  title?: NotionRichText[];
  rich_text?: NotionRichText[];
  number?: number | null;
  checkbox?: boolean;
  url?: string | null;
  email?: string | null;
  select?: { name?: string } | null;
  status?: { name?: string } | null;
  multi_select?: { name?: string }[];
  date?: { start?: string; end?: string | null } | null;
  people?: { name?: string }[];
}

/** Title nằm ở property CÓ type "title" — key của property đó đổi tuỳ page
 * (page thường: "title"; entry trong database: tuỳ tên cột user đặt), nên
 * phải quét properties tìm đúng type thay vì hardcode key "title". */
function extractPageTitle(page: NotionPage): string {
  const titleProp = Object.values(page.properties ?? {}).find((p) => p.type === "title");
  return (titleProp?.title ?? []).map((t) => t.plain_text ?? "").join("") || "(không có tiêu đề)";
}

/** Trích text thuần từ các loại block phổ biến nhất (paragraph/heading/list) —
 * bỏ qua loại block khác (image, table...) thay vì throw, vì mục đích là đọc
 * NỘI DUNG chính, không cần tái tạo lại 100% cấu trúc trang. */
function extractBlockText(block: NotionBlock): string {
  const body = block[block.type] as { rich_text?: NotionRichText[] } | undefined;
  const richText = body?.rich_text;
  if (!richText) return "";
  return richText.map((t) => t.plain_text ?? "").join("");
}

/** Rút gọn 1 giá trị property của Notion database thành kiểu JS đơn giản —
 * mỗi property type có shape khác hẳn nhau (title/rich_text là mảng rich
 * text, select/status là object {name}, multi_select là mảng object...).
 * Loại KHÔNG nhận diện được thì trả nguyên object thô thay vì bỏ qua, để
 * không mất thông tin. */
function extractPropertyValue(prop: NotionPropertyValue): unknown {
  switch (prop.type) {
    case "title":
    case "rich_text":
      return (prop.title ?? prop.rich_text ?? []).map((t) => t.plain_text ?? "").join("");
    case "number":
      return prop.number ?? null;
    case "checkbox":
      return prop.checkbox ?? false;
    case "url":
      return prop.url ?? null;
    case "email":
      return prop.email ?? null;
    case "select":
      return prop.select?.name ?? null;
    case "status":
      return prop.status?.name ?? null;
    case "multi_select":
      return (prop.multi_select ?? []).map((o) => o.name);
    case "date":
      return prop.date ? { start: prop.date.start, end: prop.date.end ?? null } : null;
    case "people":
      return (prop.people ?? []).map((p) => p.name);
    default:
      return prop;
  }
}

/** Database entry (page trong 1 database) có NHIỀU property tuỳ schema user
 * tự đặt (không chỉ "title" như page thường) — trả về TOÀN BỘ property đã
 * rút gọn, không chỉ tiêu đề, vì đây mới là dữ liệu THẬT user cần khi query database. */
function extractDatabaseEntry(page: NotionPage): Record<string, unknown> {
  const properties = (page.properties ?? {}) as Record<string, NotionPropertyValue>;
  const entry: Record<string, unknown> = { pageId: page.id, url: page.url };
  for (const [key, value] of Object.entries(properties)) {
    entry[key] = extractPropertyValue(value);
  }
  return entry;
}

// Notion ID (page/block/database) luôn ở dạng UUID (có hoặc không có dấu
// gạch ngang). Bug THẬT gặp qua sử dụng: model bỏ qua search_notion/
// query_database, tự bịa 1 chuỗi giống tên (VD parentPageId="top_products",
// không hề xuất hiện trong câu hỏi gốc — model tự đặt) thay vì ID thật, Notion
// API trả lỗi 400 khó hiểu. Chặn NGAY tại đây — TRƯỚC KHI gọi API thật (và
// trước cả khi tốn 1 lượt HITL approval cho tool destructive) — với thông báo
// đủ rõ để model tự sửa bằng cách gọi search_notion/query_database, thay vì
// thử lại y hệt và nhận đúng lỗi 400 khó hiểu lần nữa.
const NOTION_ID_PATTERN = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function assertValidNotionId(id: string, paramName: string): void {
  if (!NOTION_ID_PATTERN.test(id)) {
    throw new Error(
      `${paramName}="${id}" không phải Notion ID hợp lệ (phải là UUID) — có vẻ đang dùng TÊN/mô tả thay vì ID thật. Gọi search_notion (page) hoặc query_database (database) trước để lấy đúng ID, không tự đặt/suy ra.`,
    );
  }
}

function paragraphBlock(text: string) {
  return {
    object: "block" as const,
    type: "paragraph" as const,
    paragraph: { rich_text: [{ type: "text" as const, text: { content: text } }] },
  };
}

interface NotionDatabaseSchemaResponse {
  properties?: Record<string, { type?: string }>;
}

function toNotionTypedProperty(propType: string | undefined, value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  switch (propType) {
    case "title":
      return { title: [{ type: "text", text: { content: String(value ?? "") } }] };
    case "rich_text":
      return { rich_text: [{ type: "text", text: { content: String(value ?? "") } }] };
    case "number":
      return { number: typeof value === "number" ? value : Number(value) };
    case "checkbox":
      return { checkbox: Boolean(value) };
    case "url":
      return { url: value === null || value === "" ? null : String(value) };
    case "email":
      return { email: value === null || value === "" ? null : String(value) };
    case "select":
      return { select: value ? { name: String(value) } : null };
    case "status":
      return { status: value ? { name: String(value) } : null };
    case "multi_select": {
      const list = Array.isArray(value) ? value : [value];
      return { multi_select: list.filter((x) => x !== null && x !== undefined).map((x) => ({ name: String(x) })) };
    }
    case "date":
      return { date: value ? { start: String(value) } : null };
    default:
      if (typeof value === "number") return { number: value };
      if (typeof value === "boolean") return { checkbox: value };
      return { rich_text: [{ type: "text", text: { content: String(value ?? "") } }] };
  }
}

async function resolveDatabasePropertiesPayload(
  databaseId: string,
  rawProperties: Record<string, unknown>,
  config: NotionConnectionConfig | undefined,
): Promise<Record<string, unknown>> {
  const db = await notionFetch<NotionDatabaseSchemaResponse>(`/databases/${databaseId}`, config);
  const schema = db.properties ?? {};
  const mapped: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawProperties)) {
    mapped[key] = toNotionTypedProperty(schema[key]?.type, val);
  }
  return mapped;
}

export function registerNotionTools(server: McpServer) {
  // 1. TOOL: SEARCH NOTION (khám phá — tìm CẢ page LẪN database theo tiêu đề,
  // cần trước khi đọc/ghi vì Notion không có URL "biết trước" như Docs/Sheets
  // — id phải tra ra. Trước đây lọc CHỈ page (filter object=page), nhưng
  // query_database lại mô tả "gọi search_notion trước để tìm database" — mâu
  // thuẫn, database KHÔNG BAO GIỜ được trả về. Bỏ filter, trả kèm `type` để
  // model biết đi tiếp bằng get_page_content/append/update (page) hay
  // query_database (database).)
  server.registerTool(
    "search_notion",
    {
      description:
        "Tìm page HOẶC database Notion theo tiêu đề/từ khoá, trả về id + tiêu đề + url + type ('page' hoặc 'database') của các kết quả khớp. Dùng khi user nhắc tên trang/database bằng chữ (VD 'trang Roadmap', 'database Tasks') thay vì cho sẵn ID — PHẢI gọi tool này trước để lấy đúng ID, không tự bịa. Kết quả type='page' thì dùng get_page_content/append_page_content/update_block tiếp; type='database' thì dùng query_database tiếp.",
      inputSchema: {
        query: z.string().describe("Từ khoá tìm kiếm, khớp theo tiêu đề"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "search_notion",
      withAuthContext(PROVIDER, async ({ query }: { query: string }, config: NotionConnectionConfig | undefined) => {
        const result = await notionFetch<NotionSearchResponse>("/search", config, {
          method: "POST",
          body: JSON.stringify({ query }),
        });
        const pages = result.results.map((p) => ({
          pageId: p.id,
          title: extractPageTitle(p),
          url: p.url,
          type: p.object === "database" ? "database" : "page",
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(pages, null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: GET PAGE CONTENT (đọc — nội dung THẬT các block con của 1 trang)
  server.registerTool(
    "get_page_content",
    {
      description:
        "Đọc nội dung text THẬT của 1 trang Notion (các block con: đoạn văn, heading, danh sách...), trả về TỪNG block kèm blockId + type. Cần đúng pageId — nếu chưa có, gọi search_notion trước. Muốn SỬA lại 1 block đã có (không phải thêm mới), dùng blockId + type lấy từ đây gọi update_block.",
      inputSchema: {
        pageId: z.string().describe("ID của trang Notion (lấy từ search_notion hoặc URL trang)"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "get_page_content",
      withAuthContext(PROVIDER, async ({ pageId }: { pageId: string }, config: NotionConnectionConfig | undefined) => {
        assertValidNotionId(pageId, "pageId");
        const result = await notionFetch<NotionBlockChildrenResponse>(`/blocks/${pageId}/children?page_size=100`, config);
        const blocks = result.results
          .map((b) => ({ blockId: b.id, type: b.type, text: extractBlockText(b) }))
          .filter((b) => b.text);
        return { content: [{ type: "text" as const, text: JSON.stringify(blocks, null, 2) }] };
      }),
    ),
  );

  // 3. TOOL: CREATE PAGE (hành động — tạo trang MỚI, luôn cần 1 trang cha đã
  // share với integration; Notion API không cho tạo trang "gốc" tự do)
  server.registerTool(
    "create_page",
    {
      description:
        "Tạo 1 trang Notion MỚI HOÀN TOÀN bên trong 1 trang cha (parentPageId), với tiêu đề và tuỳ chọn nội dung ban đầu. Notion BẮT BUỘC phải có trang cha — nếu user không cho sẵn parentPageId, gọi search_notion trước để tìm 1 trang phù hợp làm cha (VD trang gốc của workspace họ hay dùng).",
      inputSchema: {
        parentPageId: z.string().describe("ID trang cha để tạo trang mới bên trong (lấy từ search_notion)"),
        title: z.string().describe("Tiêu đề của trang mới"),
        text: z.string().optional().describe("Nội dung text ban đầu của trang (tuỳ chọn)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "create_page",
      withAuthContext(
        PROVIDER,
        async (
          { parentPageId, title, text }: { parentPageId: string; title: string; text?: string },
          config: NotionConnectionConfig | undefined,
        ) => {
          assertValidNotionId(parentPageId, "parentPageId");
          const page = await notionFetch<NotionPage>("/pages", config, {
            method: "POST",
            body: JSON.stringify({
              parent: { page_id: parentPageId },
              properties: { title: { title: [{ text: { content: title } }] } },
              children: text ? [paragraphBlock(text)] : undefined,
            }),
          });
          return { content: [{ type: "text" as const, text: `Đã tạo trang "${title}": ${page.url ?? page.id}` }] };
        },
      ),
    ),
  );

  // 4. TOOL: APPEND PAGE CONTENT (hành động — thêm đoạn văn vào CUỐI trang, KHÔNG xoá nội dung cũ)
  server.registerTool(
    "append_page_content",
    {
      description:
        "Thêm 1 đoạn văn bản vào CUỐI 1 trang Notion đã tồn tại, không xoá nội dung cũ. Cần đúng pageId — nếu chưa có, gọi search_notion trước. KHÔNG dùng tool này để tạo trang mới (dùng create_page).",
      inputSchema: {
        pageId: z.string().describe("ID của trang Notion cần thêm nội dung"),
        text: z.string().describe("Đoạn văn bản cần thêm vào cuối trang"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "append_page_content",
      withAuthContext(PROVIDER, async ({ pageId, text }: { pageId: string; text: string }, config: NotionConnectionConfig | undefined) => {
        assertValidNotionId(pageId, "pageId");
        await notionFetch(`/blocks/${pageId}/children`, config, {
          method: "PATCH",
          body: JSON.stringify({ children: [paragraphBlock(text)] }),
        });
        return { content: [{ type: "text" as const, text: "Đã thêm nội dung vào cuối trang" }] };
      }),
    ),
  );

  // 5. TOOL: UPDATE BLOCK (hành động — SỬA ĐÈ nội dung 1 block ĐÃ CÓ, khác
  // append_page_content chỉ thêm mới. Bắt buộc cần blockType KHỚP ĐÚNG loại
  // block hiện tại (lấy từ get_page_content) — Notion API không tự suy luận
  // được loại block từ nội dung PATCH.)
  server.registerTool(
    "update_block",
    {
      description:
        "Sửa ĐÈ nội dung text của 1 block Notion ĐÃ TỒN TẠI (paragraph, heading_1, heading_2, heading_3, bulleted_list_item, numbered_list_item...), không tạo block mới. Cần blockId VÀ đúng blockType hiện tại của block đó — lấy cả 2 từ get_page_content trước, không tự đoán blockType.",
      inputSchema: {
        blockId: z.string().describe("ID của block cần sửa (lấy từ get_page_content)"),
        blockType: z.string().describe("Loại block hiện tại, PHẢI khớp đúng type trả về từ get_page_content (VD 'paragraph', 'heading_1')"),
        text: z.string().describe("Nội dung text mới, thay thế hoàn toàn nội dung cũ của block"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "update_block",
      withAuthContext(
        PROVIDER,
        async (
          { blockId, blockType, text }: { blockId: string; blockType: string; text: string },
          config: NotionConnectionConfig | undefined,
        ) => {
          assertValidNotionId(blockId, "blockId");
          await notionFetch(`/blocks/${blockId}`, config, {
            method: "PATCH",
            body: JSON.stringify({ [blockType]: { rich_text: [{ type: "text", text: { content: text } }] } }),
          });
          return { content: [{ type: "text" as const, text: "Đã cập nhật nội dung block" }] };
        },
      ),
    ),
  );

  // 6. TOOL: QUERY DATABASE (đọc — dữ liệu THẬT trong 1 Notion database,
  // khác search_notion/get_page_content vốn chỉ làm việc với page tự do;
  // phần lớn Notion thực tế tổ chức dữ liệu bằng database có filter/sort)
  server.registerTool(
    "query_database",
    {
      description:
        "Truy vấn dữ liệu THẬT trong 1 Notion database (bảng có cột/filter, VD database Tasks/CRM), trả về TỪNG dòng kèm toàn bộ property đã rút gọn (không chỉ tiêu đề). Cần đúng databaseId — nếu chưa có, gọi search_notion (database cũng là 1 loại object Notion trả về khi tìm theo tên). filter (tuỳ chọn) dùng ĐÚNG cú pháp filter object của Notion API v1 (https://developers.notion.com/reference/post-database-query-filter) — không có DSL riêng nào khác.",
      inputSchema: {
        databaseId: z.string().describe("ID của database Notion"),
        filter: z.record(z.string(), z.unknown()).optional().describe("Filter object đúng cú pháp Notion API (tuỳ chọn — không truyền thì lấy hết)"),
        pageSize: z.number().int().min(1).max(100).optional().describe("Số dòng tối đa, mặc định 50"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "query_database",
      withAuthContext(
        PROVIDER,
        async (
          { databaseId, filter, pageSize }: { databaseId: string; filter?: Record<string, unknown>; pageSize?: number },
          config: NotionConnectionConfig | undefined,
        ) => {
          assertValidNotionId(databaseId, "databaseId");
          const result = await notionFetch<NotionDatabaseQueryResponse>(`/databases/${databaseId}/query`, config, {
            method: "POST",
            body: JSON.stringify({ filter, page_size: pageSize ?? 50 }),
          });
          const entries = result.results.map(extractDatabaseEntry);
          return { content: [{ type: "text" as const, text: JSON.stringify(entries, null, 2) }] };
        },
      ),
    ),
  );

  // 7. TOOL: CREATE DATABASE ITEM
  server.registerTool(
    "create_database_item",
    {
      description:
        "Thêm 1 dòng (item/page) mới vào Notion Database. Chỉ cần truyền properties dạng đơn giản {'Tên cột': 'Giá trị', 'Số lượng': 5, 'Trạng thái': 'Done'} — tool tự map theo đúng schema Notion của database đó.",
      inputSchema: {
        databaseId: z.string().describe("UUID database Notion đích"),
        properties: z.record(z.string(), z.unknown()).describe("Map tên cột -> giá trị (hoặc Notion property object chuẩn)"),
        text: z.string().optional().describe("Nội dung đoạn văn ban đầu bên trong item (tùy chọn)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    withErrorHandling(
      "create_database_item",
      withAuthContext(
        PROVIDER,
        async (
          { databaseId, properties, text }: { databaseId: string; properties: Record<string, unknown>; text?: string },
          config: NotionConnectionConfig | undefined,
        ) => {
          assertValidNotionId(databaseId, "databaseId");
          const mappedProps = await resolveDatabasePropertiesPayload(databaseId, properties, config);
          const created = await notionFetch<NotionPage>("/pages", config, {
            method: "POST",
            body: JSON.stringify({
              parent: { database_id: databaseId },
              properties: mappedProps,
              children: text ? [paragraphBlock(text)] : undefined,
            }),
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ pageId: created.id, url: created.url }, null, 2) }] };
        },
      ),
    ),
  );

  // 8. TOOL: UPDATE DATABASE ITEM
  server.registerTool(
    "update_database_item",
    {
      description: "Cập nhật property hoặc archive 1 dòng (page) trong Notion Database.",
      inputSchema: {
        pageId: z.string().describe("UUID dòng/page cần cập nhật"),
        databaseId: z.string().optional().describe("UUID database (tùy chọn, tool tự lấy từ page nếu bỏ trống)"),
        properties: z.record(z.string(), z.unknown()).optional(),
        archived: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "update_database_item",
      withAuthContext(
        PROVIDER,
        async (
          { pageId, databaseId, properties, archived }: { pageId: string; databaseId?: string; properties?: Record<string, unknown>; archived?: boolean },
          config: NotionConnectionConfig | undefined,
        ) => {
          assertValidNotionId(pageId, "pageId");
          const body: Record<string, unknown> = {};
          if (archived !== undefined) body.archived = archived;
          if (properties && Object.keys(properties).length > 0) {
            let dbId = databaseId?.trim();
            if (dbId) {
              assertValidNotionId(dbId, "databaseId");
            } else {
              const pageInfo = await notionFetch<{ parent?: { database_id?: string } }>(`/pages/${pageId}`, config);
              dbId = pageInfo.parent?.database_id;
            }
            if (!dbId) throw new ValidationError("Page này không thuộc Notion database nào để auto-map properties.");
            body.properties = await resolveDatabasePropertiesPayload(dbId, properties, config);
          }
          const updated = await notionFetch<NotionPage>(`/pages/${pageId}`, config, {
            method: "PATCH",
            body: JSON.stringify(body),
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ pageId: updated.id, url: updated.url }, null, 2) }] };
        },
      ),
    ),
  );
}
