import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { calendarFetch, type GoogleCalendarConnectionConfig } from "@/tools/google_calendar/utils/google-calendar-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "google_calendar";

// Mặc định cho request KHÔNG truyền timeZone — dự án phục vụ user Việt Nam,
// tránh bắt LLM phải tự đoán/luôn phải truyền lại timezone cho mọi lời gọi.
const DEFAULT_TIME_ZONE = "Asia/Ho_Chi_Minh";

interface GoogleCalendarEventTime {
  dateTime?: string;
  date?: string; // sự kiện cả ngày (không giờ cụ thể) dùng field này thay vì dateTime
}

interface GoogleCalendarEvent {
  id: string;
  summary?: string;
  location?: string;
  start?: GoogleCalendarEventTime;
  end?: GoogleCalendarEventTime;
  attendees?: { email: string }[];
  htmlLink?: string;
}

interface GoogleCalendarEventsListResponse {
  items: GoogleCalendarEvent[];
}

function summarizeEvent(e: GoogleCalendarEvent) {
  return {
    eventId: e.id,
    summary: e.summary ?? "(không có tiêu đề)",
    start: e.start?.dateTime ?? e.start?.date ?? null,
    end: e.end?.dateTime ?? e.end?.date ?? null,
    location: e.location ?? null,
    attendees: (e.attendees ?? []).map((a) => a.email),
  };
}

export function registerGoogleCalendarTools(server: McpServer) {
  // 1. TOOL: LIST CALENDAR EVENTS (dữ liệu thật — sự kiện trong 1 khoảng thời
  // gian, LLM tự so sánh/lọc giờ trùng nhau từ dữ liệu trả về, tool không tự
  // phát hiện trùng lịch)
  server.registerTool(
    "list_calendar_events",
    {
      description:
        "Lấy danh sách sự kiện THẬT trên Google Calendar (lịch chính 'primary') trong 1 khoảng thời gian, sắp theo thời gian bắt đầu. Dùng khi user hỏi có cuộc họp/sự kiện nào không. Muốn biết có TRÙNG GIỜ giữa 2 sự kiện hay không, tự so sánh start/end trả về — tool này không tự phát hiện trùng lịch.",
      inputSchema: {
        timeMin: z.string().describe("Thời điểm bắt đầu khoảng cần xem, ISO 8601 (VD '2026-07-25T00:00:00+07:00')"),
        timeMax: z.string().describe("Thời điểm kết thúc khoảng cần xem, ISO 8601"),
        query: z.string().optional().describe("Từ khóa lọc sự kiện (tùy chọn)"),
        maxResults: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_calendar_events",
      withAuthContext(
        PROVIDER,
        async ({ timeMin, timeMax, query, maxResults }: { timeMin: string; timeMax: string; query?: string; maxResults?: number }, config: GoogleCalendarConnectionConfig | undefined) => {
          const params = new URLSearchParams({
            timeMin,
            timeMax,
            singleEvents: "true",
            orderBy: "startTime",
          });
          if (query?.trim()) params.set("q", query.trim());
          if (maxResults !== undefined) params.set("maxResults", String(maxResults));
          const result = await calendarFetch<GoogleCalendarEventsListResponse>(`/calendars/primary/events?${params}`, config);
          const summary = result.items.map(summarizeEvent);
          return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
        },
      ),
    ),
  );

  // 2. TOOL: CREATE CALENDAR EVENT (hành động — tạo sự kiện MỚI trên lịch chính)
  server.registerTool(
    "create_calendar_event",
    {
      description:
        "Tạo 1 sự kiện MỚI trên Google Calendar (lịch chính 'primary'). Đây là hành động THAY ĐỔI dữ liệu thật — chỉ dùng khi user rõ ràng muốn tạo/đặt lịch, không tự ý tạo khi chỉ đang hỏi thông tin.",
      inputSchema: {
        summary: z.string().describe("Tiêu đề sự kiện"),
        startDateTime: z.string().describe("Thời điểm bắt đầu, ISO 8601 (VD '2026-07-26T10:00:00+07:00')"),
        endDateTime: z.string().describe("Thời điểm kết thúc, ISO 8601"),
        timeZone: z.string().optional().describe(`Timezone IANA, mặc định "${DEFAULT_TIME_ZONE}" nếu không truyền`),
        location: z.string().optional().describe("Địa điểm (tuỳ chọn)"),
        description: z.string().optional().describe("Mô tả chi tiết (tuỳ chọn)"),
        attendeeEmails: z.array(z.string()).optional().describe("Danh sách email người tham dự (tuỳ chọn)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "create_calendar_event",
      withAuthContext(
        PROVIDER,
        async (
          args: {
            summary: string;
            startDateTime: string;
            endDateTime: string;
            timeZone?: string;
            location?: string;
            description?: string;
            attendeeEmails?: string[];
          },
          config: GoogleCalendarConnectionConfig | undefined,
        ) => {
          const timeZone = args.timeZone ?? DEFAULT_TIME_ZONE;
          const event = await calendarFetch<GoogleCalendarEvent>("/calendars/primary/events", config, {
            method: "POST",
            body: JSON.stringify({
              summary: args.summary,
              location: args.location,
              description: args.description,
              start: { dateTime: args.startDateTime, timeZone },
              end: { dateTime: args.endDateTime, timeZone },
              attendees: args.attendeeEmails?.map((email) => ({ email })),
            }),
          });
          return {
            content: [{ type: "text" as const, text: `Đã tạo sự kiện "${args.summary}": ${event.htmlLink ?? event.id}` }],
          };
        },
      ),
    ),
  );

  // 3. TOOL: UPDATE CALENDAR EVENT
  server.registerTool(
    "update_calendar_event",
    {
      description: "Cập nhật tiêu đề, giờ họp, địa điểm, mô tả hoặc khách mời của 1 sự kiện đã có trên Google Calendar.",
      inputSchema: {
        eventId: z.string().describe("ID sự kiện (lấy từ list_calendar_events)"),
        summary: z.string().optional(),
        startDateTime: z.string().optional(),
        endDateTime: z.string().optional(),
        timeZone: z.string().optional(),
        location: z.string().optional(),
        description: z.string().optional(),
        attendeeEmails: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "update_calendar_event",
      withAuthContext(
        PROVIDER,
        async (
          args: { eventId: string; summary?: string; startDateTime?: string; endDateTime?: string; timeZone?: string; location?: string; description?: string; attendeeEmails?: string[] },
          config: GoogleCalendarConnectionConfig | undefined,
        ) => {
          const tz = args.timeZone ?? DEFAULT_TIME_ZONE;
          const patch: Record<string, unknown> = {};
          if (args.summary !== undefined) patch.summary = args.summary;
          if (args.location !== undefined) patch.location = args.location;
          if (args.description !== undefined) patch.description = args.description;
          if (args.startDateTime !== undefined) patch.start = { dateTime: args.startDateTime, timeZone: tz };
          if (args.endDateTime !== undefined) patch.end = { dateTime: args.endDateTime, timeZone: tz };
          if (args.attendeeEmails !== undefined) patch.attendees = args.attendeeEmails.map((email) => ({ email }));
          const updated = await calendarFetch<GoogleCalendarEvent>(`/calendars/primary/events/${encodeURIComponent(args.eventId)}`, config, {
            method: "PATCH",
            body: JSON.stringify(patch),
          });
          return { content: [{ type: "text" as const, text: JSON.stringify(summarizeEvent(updated), null, 2) }] };
        },
      ),
    ),
  );

  // 4. TOOL: DELETE CALENDAR EVENT
  server.registerTool(
    "delete_calendar_event",
    {
      description: "Hủy/xóa 1 sự kiện khỏi Google Calendar chính theo eventId.",
      inputSchema: { eventId: z.string().describe("ID sự kiện cần xóa") },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "delete_calendar_event",
      withAuthContext(
        PROVIDER,
        async ({ eventId }: { eventId: string }, config: GoogleCalendarConnectionConfig | undefined) => {
          await calendarFetch<void>(`/calendars/primary/events/${encodeURIComponent(eventId)}`, config, { method: "DELETE" });
          return { content: [{ type: "text" as const, text: JSON.stringify({ deletedEventId: eventId }, null, 2) }] };
        },
      ),
    ),
  );
}
