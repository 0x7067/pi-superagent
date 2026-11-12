const encoder = new TextEncoder();

/** Slack accepts a signed request only when its timestamp is this close to the present. */
const MAX_SKEW_SECONDS = 300;

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether two strings are equal; hashing both sides keeps the comparison's time independent of where they differ. */
async function sameText(expected: string, received: string): Promise<boolean> {
  const left = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(expected)));
  const right = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(received)));
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

/** True when the body was signed by Slack with this secret and the timestamp is within 5 minutes of `nowSeconds`. */
export async function verifySlackSignature(args: {
  secret: string;
  body: string;
  timestamp: string | null;
  signature: string | null;
  nowSeconds: number;
}): Promise<boolean> {
  const { secret, body, timestamp, signature, nowSeconds } = args;
  if (secret === "" || timestamp === null || signature === null) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`));
  return sameText(`v0=${hex(mac)}`, signature);
}

export type SlackEvent =
  | { kind: "challenge"; challenge: string }
  | {
      kind: "mention";
      eventId: string;
      team: string;
      channel: string;
      user: string;
      text: string;
      ts: string;
      threadTs: string;
    }
  | {
      kind: "message";
      eventId: string;
      team: string;
      channel: string;
      user: string;
      text: string;
      ts: string;
      threadTs: string;
    }
  | { kind: "ignored"; reason: string };

type EventFields = Omit<Extract<SlackEvent, { kind: "mention" }>, "kind">;

const ignored = (reason: string): SlackEvent => ({ kind: "ignored", reason });

/** The fields the agent acts on, each checked for its type; `undefined` when one is missing or malformed. */
function readFields(
  payload: Record<string, unknown>,
  event: Record<string, unknown>,
): EventFields | undefined {
  const { event_id: eventId, team_id: team } = payload;
  const { channel, user, text, ts, thread_ts: thread } = event;
  if (
    typeof eventId !== "string" ||
    typeof team !== "string" ||
    typeof channel !== "string" ||
    typeof user !== "string" ||
    typeof text !== "string" ||
    typeof ts !== "string" ||
    (thread !== undefined && typeof thread !== "string")
  ) {
    return undefined;
  }
  return { eventId, team, channel, user, text, ts, threadTs: thread ?? ts };
}

/** Reads a verified Slack request body; anything the agent does not act on is ignored with a reason. */
export function parseSlackEvent(payload: unknown): SlackEvent {
  if (!isRecord(payload)) return ignored("payload is not an object");
  if (payload.type === "url_verification") {
    return typeof payload.challenge === "string"
      ? { kind: "challenge", challenge: payload.challenge }
      : ignored("url_verification without challenge");
  }
  if (payload.type !== "event_callback") return ignored("unknown payload type");
  const event = payload.event;
  if (!isRecord(event)) return ignored("event missing");
  if (event.bot_id !== undefined) return ignored("bot message");
  if (event.subtype !== undefined) return ignored("message subtype");
  if (event.type === "message" && (event.channel_type === "im" || event.channel_type === "mpim")) {
    return ignored("direct message");
  }
  const fields = readFields(payload, event);
  if (fields === undefined) return ignored("malformed event");
  if (event.type === "app_mention") return { kind: "mention", ...fields };
  if (
    event.type === "message" &&
    (event.channel_type === "channel" || event.channel_type === "group")
  ) {
    return { kind: "message", ...fields };
  }
  return ignored("unknown event type");
}
