import { fetchPublicImage } from "../fetch.ts";
import type { AdmissionMessage } from "../admission.ts";
import { imagesIn } from "../admission.ts";
/** The Slack operations the agent performs, as the bot. */
export interface SlackPort {
  /**
   * Posts one message in a thread and returns its ts. `key` travels as message metadata, so `repliedKeys` can later
   * tell that this message went out.
   */
  postMessage(args: {
    channel: string;
    threadTs: string;
    text: string;
    key: string;
  }): Promise<string>;
  /** The key of every message the agent posted in the thread, oldest first. */
  readImage(url: string): ReturnType<typeof fetchPublicImage>;
  threadMessages(args: { channel: string; threadTs: string }): Promise<AdmissionMessage[]>;
  repliedKeys(args: { channel: string; threadTs: string }): Promise<string[]>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The `event_type` of the metadata every reply carries. */
const REPLY_EVENT = "superagent_reply";

/** The key of a message's reply metadata; `undefined` for any other message. */
function replyKey(message: unknown): string | undefined {
  if (!isRecord(message) || !isRecord(message.metadata)) return undefined;
  const { event_type: type, event_payload: payload } = message.metadata;
  if (type !== REPLY_EVENT || !isRecord(payload)) return undefined;
  return typeof payload.key === "string" ? payload.key : undefined;
}

/** The agent writes its messages in Markdown; Slack's own markup writes a link as `<url|label>`. */
export const mrkdwn = (text: string): string =>
  text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>");

/** Slack's Web API for posting the agent's replies. */
export function slackClient(args: {
  token: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}): SlackPort {
  const send = args.fetch ?? fetch;
  const apiUrl = args.apiUrl ?? "https://slack.com/api";
  const headers = {
    Authorization: `Bearer ${args.token}`,
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "pi-superagent",
  };
  /** The JSON body of a Web API answer; HTTP errors and `ok: false` throw. */
  const read = async (method: string, response: Response): Promise<Record<string, unknown>> => {
    if (!response.ok) {
      throw new Error(
        `${method} failed: ${response.status} ${(await response.text()).slice(0, 200)}`,
      );
    }
    // Slack reports most failures as HTTP 200 with `ok: false`.
    const result: unknown = await response.json();
    if (!isRecord(result) || result.ok !== true) {
      const error =
        isRecord(result) && typeof result.error === "string" ? result.error : "unknown error";
      throw new Error(`${method} failed: ${error}`);
    }
    return result;
  };
  return {
    postMessage: async ({ channel, threadTs, text, key }) => {
      const response = await send(`${apiUrl}/chat.postMessage`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel,
          thread_ts: threadTs,
          text: mrkdwn(text),
          metadata: { event_type: REPLY_EVENT, event_payload: { key } },
        }),
      });
      const result = await read(`post to ${channel}`, response);
      if (typeof result.ts !== "string") throw new Error(`post to ${channel} failed: no ts`);
      return result.ts;
    },
    readImage: async (url) => {
      if (new URL(url).hostname !== "files.slack.com")
        throw new Error("Private Slack image must use files.slack.com");
      return fetchPublicImage(url, (target, init) =>
        send(target, {
          ...init,
          headers: {
            ...init.headers,
            ...(new URL(target).hostname === "files.slack.com"
              ? { Authorization: `Bearer ${args.token}` }
              : {}),
          },
        }),
      );
    },
    threadMessages: async ({ channel, threadTs }) => {
      const messages: AdmissionMessage[] = [];
      let cursor = "";
      do {
        const query = new URLSearchParams({ channel, ts: threadTs, ...(cursor ? { cursor } : {}) });
        const result = await read(
          `read of ${channel}`,
          await send(`${apiUrl}/conversations.replies?${query}`, { method: "GET", headers }),
        );
        if (!Array.isArray(result.messages))
          throw new Error(`read of ${channel} failed: no messages`);
        for (const message of result.messages) {
          if (!isRecord(message) || typeof message.ts !== "string") continue;
          const body = typeof message.text === "string" ? message.text : "";
          const files = Array.isArray(message.files)
            ? message.files.flatMap((file) =>
                isRecord(file) && typeof file.url_private === "string" ? [file.url_private] : [],
              )
            : [];
          messages.push({
            id: message.ts,
            author: typeof message.user === "string" ? message.user : "unknown",
            text: body,
            images: [...imagesIn(body), ...files],
          });
        }
        const next = isRecord(result.response_metadata) ? result.response_metadata.next_cursor : "";
        cursor = typeof next === "string" ? next : "";
      } while (cursor);
      return messages;
    },
    repliedKeys: async ({ channel, threadTs }) => {
      const keys: string[] = [];
      let cursor = "";
      do {
        const query = new URLSearchParams({
          channel,
          ts: threadTs,
          include_all_metadata: "true",
          ...(cursor === "" ? {} : { cursor }),
        });
        const result = await read(
          `read of ${channel}`,
          await send(`${apiUrl}/conversations.replies?${query}`, { method: "GET", headers }),
        );
        if (!Array.isArray(result.messages))
          throw new Error(`read of ${channel} failed: no messages`);
        for (const message of result.messages) {
          const key = replyKey(message);
          if (key !== undefined) keys.push(key);
        }
        const next = isRecord(result.response_metadata) ? result.response_metadata.next_cursor : "";
        cursor = typeof next === "string" ? next : "";
      } while (cursor !== "");
      return keys;
    },
  };
}

/** Posts a reply unless the thread already holds one with this key, so a rerun after a crash posts once. */
export async function postOnce(
  slack: SlackPort,
  args: { channel: string; threadTs: string; text: string; key: string },
): Promise<void> {
  const sent = await slack.repliedKeys({ channel: args.channel, threadTs: args.threadTs });
  if (!sent.includes(args.key)) await slack.postMessage(args);
}
