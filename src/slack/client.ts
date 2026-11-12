/** The Slack operations the agent performs, as the bot. */
export interface SlackPort {
  /** Posts one message in a thread and returns its ts. */
  postMessage(args: { channel: string; threadTs: string; text: string }): Promise<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Slack's Web API for posting the agent's replies. */
export function slackClient(args: {
  token: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}): SlackPort {
  const send = args.fetch ?? fetch;
  const apiUrl = args.apiUrl ?? "https://slack.com/api";
  return {
    postMessage: async ({ channel, threadTs, text }) => {
      const response = await send(`${apiUrl}/chat.postMessage`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${args.token}`,
          "Content-Type": "application/json; charset=utf-8",
          "User-Agent": "pi-superagent",
        },
        body: JSON.stringify({ channel, thread_ts: threadTs, text }),
      });
      if (!response.ok) {
        throw new Error(
          `post to ${channel} failed: ${response.status} ${(await response.text()).slice(0, 200)}`,
        );
      }
      // Slack reports most failures as HTTP 200 with `ok: false`.
      const result: unknown = await response.json();
      if (!isRecord(result) || result.ok !== true || typeof result.ts !== "string") {
        const error =
          isRecord(result) && typeof result.error === "string" ? result.error : "unknown error";
        throw new Error(`post to ${channel} failed: ${error}`);
      }
      return result.ts;
    },
  };
}
