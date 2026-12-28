import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockCalendarFetch = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/google_calendar/utils/google-calendar-client.js", () => ({
  calendarFetch: mockCalendarFetch,
}));

import { registerGoogleCalendarTools } from "@/tools/google_calendar/google_calendar.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

function registerAndCapture() {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
  } as unknown as McpServer;
  registerGoogleCalendarTools(server);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ access_token: "at-abc" });
});

describe("list_calendar_events", () => {
  it("requests /calendars/primary/events with singleEvents+orderBy and maps the summary fields", async () => {
    mockCalendarFetch.mockResolvedValue({
      items: [
        {
          id: "evt-1",
          summary: "Họp team",
          location: "Phòng A",
          start: { dateTime: "2026-07-26T10:00:00+07:00" },
          end: { dateTime: "2026-07-26T11:00:00+07:00" },
          attendees: [{ email: "a@x.com" }, { email: "b@x.com" }],
        },
      ],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("list_calendar_events")!(
      { timeMin: "2026-07-26T00:00:00+07:00", timeMax: "2026-07-27T00:00:00+07:00" },
      EXTRA,
    );

    expect(mockCalendarFetch).toHaveBeenCalledWith(
      "/calendars/primary/events?timeMin=2026-07-26T00%3A00%3A00%2B07%3A00&timeMax=2026-07-27T00%3A00%3A00%2B07%3A00&singleEvents=true&orderBy=startTime",
      { access_token: "at-abc" },
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      {
        eventId: "evt-1",
        summary: "Họp team",
        start: "2026-07-26T10:00:00+07:00",
        end: "2026-07-26T11:00:00+07:00",
        location: "Phòng A",
        attendees: ["a@x.com", "b@x.com"],
      },
    ]);
  });

  it("falls back to the all-day date field when dateTime is absent, and defaults missing summary/location/attendees", async () => {
    mockCalendarFetch.mockResolvedValue({
      items: [{ id: "evt-2", start: { date: "2026-07-26" }, end: { date: "2026-07-27" } }],
    });

    const { tools } = registerAndCapture();
    const result = await tools.get("list_calendar_events")!({ timeMin: "a", timeMax: "b" }, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual([
      { eventId: "evt-2", summary: "(không có tiêu đề)", start: "2026-07-26", end: "2026-07-27", location: null, attendees: [] },
    ]);
  });
});

describe("create_calendar_event", () => {
  it("POSTs start/end wrapped with the given timeZone and returns the event link", async () => {
    mockCalendarFetch.mockResolvedValue({ id: "evt-9", htmlLink: "https://calendar.google.com/event?eid=evt-9" });

    const { tools } = registerAndCapture();
    const result = await tools.get("create_calendar_event")!(
      {
        summary: "Test Meeting",
        startDateTime: "2026-07-26T10:00:00+07:00",
        endDateTime: "2026-07-26T11:00:00+07:00",
        timeZone: "Asia/Bangkok",
        location: "Room 1",
        description: "desc",
        attendeeEmails: ["a@x.com"],
      },
      EXTRA,
    );

    expect(mockCalendarFetch).toHaveBeenCalledWith("/calendars/primary/events", { access_token: "at-abc" }, {
      method: "POST",
      body: JSON.stringify({
        summary: "Test Meeting",
        location: "Room 1",
        description: "desc",
        start: { dateTime: "2026-07-26T10:00:00+07:00", timeZone: "Asia/Bangkok" },
        end: { dateTime: "2026-07-26T11:00:00+07:00", timeZone: "Asia/Bangkok" },
        attendees: [{ email: "a@x.com" }],
      }),
    });
    expect(result.content[0].text).toBe('Đã tạo sự kiện "Test Meeting": https://calendar.google.com/event?eid=evt-9');
  });

  it("defaults timeZone to Asia/Ho_Chi_Minh when not given, and omits attendees when not given", async () => {
    mockCalendarFetch.mockResolvedValue({ id: "evt-9", htmlLink: "u" });

    const { tools } = registerAndCapture();
    await tools.get("create_calendar_event")!(
      { summary: "x", startDateTime: "s", endDateTime: "e" },
      EXTRA,
    );

    const body = JSON.parse((mockCalendarFetch.mock.calls[0]![2] as { body: string }).body);
    expect(body.start.timeZone).toBe("Asia/Ho_Chi_Minh");
    expect(body.end.timeZone).toBe("Asia/Ho_Chi_Minh");
    expect(body.attendees).toBeUndefined();
  });
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth for provider 'google_calendar' using the caller's ownerId", async () => {
    mockCalendarFetch.mockResolvedValue({ items: [] });

    const { tools } = registerAndCapture();
    await tools.get("list_calendar_events")!({ timeMin: "a", timeMax: "b" }, { authInfo: { extra: { ownerId: "user-99" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-99", "google_calendar");
  });

  it("fails cleanly (isError, no crash) when the Calendar API call itself throws", async () => {
    mockCalendarFetch.mockRejectedValue(new Error("Google Calendar API trả lỗi 401 Unauthorized"));

    const { tools } = registerAndCapture();
    const result = await tools.get("list_calendar_events")!({ timeMin: "a", timeMax: "b" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks list_calendar_events with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    expect(configs.get("list_calendar_events")?.annotations).toEqual({ readOnlyHint: true });
  });

  it("marks create_calendar_event with destructiveHint: true — runs UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    for (const name of ["create_calendar_event", "update_calendar_event", "delete_calendar_event"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("supports query filter, update_calendar_event (PATCH), and delete_calendar_event (DELETE)", async () => {
    mockCalendarFetch
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ id: "evt-1", summary: "Updated", start: { dateTime: "2026-07-26T11:00:00+07:00" }, end: { dateTime: "2026-07-26T12:00:00+07:00" } })
      .mockResolvedValueOnce(undefined);

    const { tools } = registerAndCapture();
    await tools.get("list_calendar_events")!({ timeMin: "a", timeMax: "b", query: "Review", maxResults: 10 }, EXTRA);
    expect(String(mockCalendarFetch.mock.calls[0]![0])).toContain("q=Review");
    expect(String(mockCalendarFetch.mock.calls[0]![0])).toContain("maxResults=10");

    const updRes = await tools.get("update_calendar_event")!({ eventId: "evt-1", summary: "Updated" }, EXTRA);
    expect(JSON.parse(updRes.content[0].text).summary).toBe("Updated");

    const delRes = await tools.get("delete_calendar_event")!({ eventId: "evt-1" }, EXTRA);
    expect(JSON.parse(delRes.content[0].text)).toEqual({ deletedEventId: "evt-1" });
  });
});
