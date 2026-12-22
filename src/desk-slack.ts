import { createSlackTools, SlackApiError, type SlackFetch } from "@future-agi/omega-core";
import type { ServiceSettings, SlackKeys } from "./integrations.ts";

export interface SlackSender {
  post(text: string): Promise<{ channel: string; ts: string }>;
  findRef(ref: string): Promise<"found" | "missing" | "unknown">;
}

export interface SlackSenderOptions {
  fetch?: SlackFetch;
  timeoutMs?: number;
}

const SLACK_API = "https://slack.com/api";
const CHANNEL_ID = /^[CG][A-Z0-9]{8,}$/;

type Tool = ReturnType<typeof createSlackTools>[number];

function toolByName(tools: Tool[], name: string): Tool {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`Slack tool ${name} is missing`);
  return tool;
}

function baseFetch(settings: ServiceSettings, custom?: SlackFetch): SlackFetch {
  const base = settings.baseUrl?.replace(/\/$/, "");
  const inner: SlackFetch = custom ?? ((url, init) => globalThis.fetch(url, init));
  if (base === undefined || base === "") return inner;
  return (url, init) => inner(url.replace(SLACK_API, base), init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Turn a Slack failure into one plain sentence with a hint. */
export function describeSlackError(error: unknown): string {
  const code = error instanceof SlackApiError ? error.code : isRecord(error) && typeof error.code === "string" ? error.code : "";
  switch (code) {
    case "not_in_channel":
      return "Slack says the bot is not in that channel. Invite it with /invite in the channel.";
    case "channel_not_found":
      return "Slack can't find that channel. Check channel= in the Slack key file.";
    case "invalid_auth":
      return "Slack rejected the bot token. Check token= in the Slack key file.";
    case "missing_scope":
      return "The Slack bot is missing a scope it needs. Add the scope and reinstall the app.";
    case "ratelimited":
      return "Slack is rate limiting the bot. It will try again shortly.";
    case "timeout":
      return "Slack did not answer in time. It will try again shortly.";
    default:
      return code === "" ? "Slack request failed." : `Slack request failed (${code}).`;
  }
}

/** Create a small Slack sender over the Omega Slack tools. */
export function createSlackSender(
  settings: ServiceSettings,
  keys: SlackKeys,
  options: SlackSenderOptions = {}
): SlackSender {
  const tools = createSlackTools({
    token: keys.token,
    fetch: baseFetch(settings, options.fetch),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
  });
  const postTool = toolByName(tools, "slack_post_message");
  const historyTool = toolByName(tools, "slack_channel_history");
  const listTool = toolByName(tools, "slack_list_channels");
  let channelId: string | null = CHANNEL_ID.test(keys.channel) ? keys.channel : null;

  async function resolveChannel(): Promise<string> {
    if (channelId !== null) return channelId;
    const wanted = keys.channel.toLowerCase();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const input: { limit: number; cursor?: string } = { limit: 200 };
      if (cursor !== undefined) input.cursor = cursor;
      const result = await listTool.execute(input, {} as never);
      if (!isRecord(result) || !Array.isArray(result.channels)) break;
      for (const entry of result.channels) {
        if (!isRecord(entry)) continue;
        if (typeof entry.name === "string" && entry.name.toLowerCase() === wanted && typeof entry.id === "string") {
          channelId = entry.id;
          return channelId;
        }
      }
      const next = result.nextCursor;
      if (typeof next !== "string" || next === "") break;
      cursor = next;
    }
    throw new Error("Slack channel not found. Check channel= in the Slack key file.");
  }

  return {
    async post(text: string): Promise<{ channel: string; ts: string }> {
      const channel = await resolveChannel();
      const result = await postTool.execute({ channel, text }, {} as never);
      const record = isRecord(result) ? result : {};
      return {
        channel: typeof record.channel === "string" ? record.channel : channel,
        ts: typeof record.ts === "string" ? record.ts : ""
      };
    },
    async findRef(ref: string): Promise<"found" | "missing" | "unknown"> {
      try {
        const channel = await resolveChannel();
        const result = await historyTool.execute({ channel, limit: 200 }, {} as never);
        if (!isRecord(result) || !Array.isArray(result.messages)) return "unknown";
        for (const message of result.messages) {
          if (isRecord(message) && typeof message.text === "string" && message.text.includes(ref)) return "found";
        }
        return "missing";
      } catch {
        return "unknown";
      }
    }
  };
}
