import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { slackFetch, type SlackConnectionConfig } from "@/tools/slack/utils/slack-client.js";
import { withErrorHandling } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "slack";

interface SlackChannel {
  id: string;
  name: string;
  is_private?: boolean;
  is_member?: boolean;
  num_members?: number;
  topic?: { value?: string };
}

interface SlackChannelListResponse {
  ok: boolean;
  channels?: SlackChannel[];
}

interface SlackMessage {
  ts: string;
  user?: string;
  text?: string;
}

interface SlackHistoryResponse {
  ok: boolean;
  messages?: SlackMessage[];
}

interface SlackSearchMatch {
  ts: string;
  user?: string;
  username?: string;
  text?: string;
  channel?: { id: string; name: string };
  permalink?: string;
}

interface SlackSearchResponse {
  ok: boolean;
  messages?: { matches?: SlackSearchMatch[] };
}

interface SlackPostMessageResponse {
  ok: boolean;
  ts?: string;
  channel?: string;
}

export function registerSlackTools(server: McpServer) {
  // 1. TOOL: LIST CHANNELS (khám phá — biết có channel nào + đúng channelId trước khi đọc/gửi)
  server.registerTool(
    "list_channels",
    {
      description:
        "Liệt kê các channel Slack (public + private) mà user là thành viên hoặc có quyền xem — tên, ID, riêng tư/công khai, số thành viên, topic. Dùng khi user hỏi có channel nào, hoặc cần đúng channelId trước khi gọi read_channel_messages/send_message.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional().describe("Số channel tối đa, mặc định 100"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "list_channels",
      withAuthContext(PROVIDER, async ({ limit }: { limit?: number }, config: SlackConnectionConfig | undefined) => {
        const params = new URLSearchParams({ types: "public_channel,private_channel", limit: String(limit ?? 100) });
        const result = await slackFetch<SlackChannelListResponse>(`/conversations.list?${params}`, config);
        const summary = (result.channels ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          private: c.is_private,
          member: c.is_member,
          members: c.num_members,
          topic: c.topic?.value,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 2. TOOL: SEARCH MESSAGES (khám phá — tìm message theo từ khóa xuyên toàn workspace)
  server.registerTool(
    "search_messages",
    {
      description:
        "Tìm message theo từ khóa/cú pháp tìm kiếm Slack (VD 'in:#general', 'from:@someone', 'deploy failed') xuyên suốt các channel user có quyền truy cập. Dùng khi user hỏi ai đã nói gì/khi nào mà chưa biết đúng channel — nếu đã biết đúng channel, dùng read_channel_messages sẽ chính xác và đầy đủ hơn.",
      inputSchema: {
        query: z.string().describe("Từ khóa hoặc cú pháp tìm kiếm Slack"),
        count: z.number().int().min(1).max(100).optional().describe("Số kết quả tối đa, mặc định 20"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "search_messages",
      withAuthContext(PROVIDER, async ({ query, count }: { query: string; count?: number }, config: SlackConnectionConfig | undefined) => {
        const params = new URLSearchParams({ query, count: String(count ?? 20) });
        const result = await slackFetch<SlackSearchResponse>(`/search.messages?${params}`, config);
        const summary = (result.messages?.matches ?? []).map((m) => ({
          channel: m.channel?.name,
          user: m.username ?? m.user,
          text: m.text,
          ts: m.ts,
          permalink: m.permalink,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      }),
    ),
  );

  // 3. TOOL: READ CHANNEL MESSAGES (dữ liệu thật — lịch sử tin nhắn của đúng 1 channel)
  server.registerTool(
    "read_channel_messages",
    {
      description:
        "Đọc lịch sử tin nhắn THẬT của đúng 1 channel (mới nhất trước). Cần đúng channelId — nếu chưa chắc, gọi list_channels trước.",
      inputSchema: {
        channelId: z.string().describe("ID channel, VD 'C0123456789' — lấy từ list_channels"),
        limit: z.number().int().min(1).max(200).optional().describe("Số message tối đa, mặc định 20"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling(
      "read_channel_messages",
      withAuthContext(
        PROVIDER,
        async ({ channelId, limit }: { channelId: string; limit?: number }, config: SlackConnectionConfig | undefined) => {
          const params = new URLSearchParams({ channel: channelId, limit: String(limit ?? 20) });
          const result = await slackFetch<SlackHistoryResponse>(`/conversations.history?${params}`, config);
          const summary = (result.messages ?? []).map((m) => ({ user: m.user, text: m.text, ts: m.ts }));
          return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
        },
      ),
    ),
  );

  // 4. TOOL: SEND MESSAGE (hành động — gửi tin nhắn THẬT thay mặt user)
  server.registerTool(
    "send_message",
    {
      description:
        "Gửi 1 tin nhắn mới vào channel/DM Slack thay mặt user. Đây là hành động THAY ĐỔI dữ liệu thật (tin nhắn sẽ thật sự được gửi) — chỉ dùng khi user rõ ràng muốn gửi, không tự ý gửi khi chỉ đang hỏi thông tin hoặc soạn nội dung.",
      inputSchema: {
        channelId: z.string().describe("ID channel hoặc user (DM), VD 'C0123456789' — lấy từ list_channels"),
        text: z.string().describe("Nội dung tin nhắn"),
        threadTs: z.string().optional().describe("ts của message gốc nếu muốn reply trong thread"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling(
      "send_message",
      withAuthContext(
        PROVIDER,
        async (
          { channelId, text, threadTs }: { channelId: string; text: string; threadTs?: string },
          config: SlackConnectionConfig | undefined,
        ) => {
          const result = await slackFetch<SlackPostMessageResponse>("/chat.postMessage", config, {
            method: "POST",
            body: JSON.stringify({ channel: channelId, text, ...(threadTs ? { thread_ts: threadTs } : {}) }),
          });
          return { content: [{ type: "text" as const, text: `Đã gửi tin nhắn vào ${channelId} (ts: ${result.ts})` }] };
        },
      ),
    ),
  );

  // 5. RESOURCE: CHANNELS
  server.registerResource(
    "slack-channels",
    "resource://slack/channels",
    { description: "List of accessible Slack channels", mimeType: "application/json" },
    withAuthContext(PROVIDER, async (_uri: URL, config: SlackConnectionConfig | undefined) => {
      const params = new URLSearchParams({ types: "public_channel,private_channel", limit: "100" });
      const result = await slackFetch<SlackChannelListResponse>(`/conversations.list?${params}`, config);
      const summary = (result.channels ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        private: c.is_private,
        member: c.is_member,
        members: c.num_members,
        topic: c.topic?.value,
      }));
      return {
        contents: [{ uri: "resource://slack/channels", mimeType: "application/json", text: JSON.stringify(summary, null, 2) }]
      };
    })
  );

  // 6. PROMPT: DAILY STANDUP
  server.registerPrompt(
    "daily_standup",
    {
      description: "Gather updates and send a daily standup report",
      argsSchema: {
        channelId: z.string().describe("Channel ID to send the standup to")
      }
    },
    ({ channelId }) => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `Search for messages containing 'update' or 'done' today across all channels, compile a brief summary of what the team worked on, and send a message to channel ${channelId}.`
          }
        }]
      };
    }
  );
}
