import { describe, expect, it } from "vitest";
import { parseConfig, slackLogin } from "../src/github/config.ts";
import { parseSlackEvent, verifySlackSignature } from "../src/slack/events.ts";
import { slackClient } from "../src/slack/client.ts";

const NOW = 1_800_000_000;
const SECRET = "signing-secret";
const BODY = '{"type":"event_callback"}';

async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );
  const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `v0=${hex}`;
}

async function verify(overrides: {
  body?: string;
  secret?: string;
  timestamp?: string | null;
  signature?: string | null;
  at?: number;
}): Promise<boolean> {
  const timestamp = overrides.timestamp === undefined ? String(NOW) : overrides.timestamp;
  return verifySlackSignature({
    secret: overrides.secret ?? SECRET,
    body: overrides.body ?? BODY,
    timestamp,
    signature:
      overrides.signature === undefined
        ? timestamp === null
          ? null
          : await sign(SECRET, timestamp, BODY)
        : overrides.signature,
    nowSeconds: overrides.at ?? NOW,
  });
}

describe("Slack request signatures", () => {
  it("accepts a correctly signed body", async () => {
    expect(await verify({})).toBe(true);
  });

  it("rejects a changed body, a wrong or empty secret, and missing headers", async () => {
    const signature = await sign(SECRET, String(NOW), BODY);
    expect(await verify({ body: `${BODY} ` })).toBe(false);
    expect(await verify({ secret: "other" })).toBe(false);
    expect(await verify({ secret: "" })).toBe(false);
    expect(await verify({ timestamp: null, signature })).toBe(false);
    expect(await verify({ signature: null })).toBe(false);
  });

  it("rejects a non-numeric timestamp", async () => {
    expect(await verify({ timestamp: "12a", signature: await sign(SECRET, "12a", BODY) })).toBe(
      false,
    );
  });

  it("rejects a timestamp with trailing whitespace", async () => {
    expect(await verify({ timestamp: "12 ", signature: await sign(SECRET, "12 ", BODY) })).toBe(
      false,
    );
  });

  it("rejects timestamps 301 seconds old or ahead and accepts exactly 300 seconds old", async () => {
    expect(await verify({ at: NOW + 301 })).toBe(false);
    expect(await verify({ at: NOW - 301 })).toBe(false);
    expect(await verify({ at: NOW + 300 })).toBe(true);
    expect(await verify({ at: NOW - 300 })).toBe(true);
  });
});

describe("parseSlackEvent", () => {
  const event = (fields: Record<string, unknown>) => ({
    type: "event_callback",
    team_id: "T1",
    event_id: "Ev1",
    event: { channel: "C1", user: "U1", text: "<@B1> fix it", ts: "10.5", ...fields },
  });

  it("returns the challenge of a URL verification", () => {
    expect(parseSlackEvent({ type: "url_verification", challenge: "abc" })).toEqual({
      kind: "challenge",
      challenge: "abc",
    });
  });

  it("reads a mention at the top level, where the thread is the message itself", () => {
    expect(parseSlackEvent(event({ type: "app_mention" }))).toEqual({
      kind: "mention",
      eventId: "Ev1",
      team: "T1",
      channel: "C1",
      user: "U1",
      text: "<@B1> fix it",
      ts: "10.5",
      threadTs: "10.5",
    });
  });

  it("reads a mention inside a thread under the thread's ts", () => {
    expect(parseSlackEvent(event({ type: "app_mention", thread_ts: "9.1" }))).toMatchObject({
      kind: "mention",
      threadTs: "9.1",
    });
  });

  it("reads a channel message", () => {
    expect(parseSlackEvent(event({ type: "message", channel_type: "channel" }))).toMatchObject({
      kind: "message",
      channel: "C1",
      threadTs: "10.5",
    });
  });

  it("ignores bot messages, edits and direct messages", () => {
    expect(
      parseSlackEvent(event({ type: "message", channel_type: "channel", bot_id: "B1" })).kind,
    ).toBe("ignored");
    expect(
      parseSlackEvent(
        event({ type: "message", channel_type: "channel", subtype: "message_changed" }),
      ).kind,
    ).toBe("ignored");
    expect(parseSlackEvent(event({ type: "message", channel_type: "im" })).kind).toBe("ignored");
  });

  it("ignores a payload missing event_id and a payload that is not an object", () => {
    const { event_id: _eventId, ...withoutId } = event({ type: "app_mention" });
    expect(parseSlackEvent(withoutId).kind).toBe("ignored");
    expect(parseSlackEvent("not an object").kind).toBe("ignored");
    expect(parseSlackEvent(null).kind).toBe("ignored");
  });
});

const reply = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

describe("slackClient", () => {
  it("posts the reply with the bearer token and returns its ts", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = slackClient({
      token: "xoxb-1",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return reply({ ok: true, ts: "11.2" });
      },
    });
    const ts = await client.postMessage({
      channel: "C1",
      threadTs: "10.5",
      text: "done",
      key: "k1",
    });
    expect(ts).toBe("11.2");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer xoxb-1");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      channel: "C1",
      thread_ts: "10.5",
      text: "done",
      metadata: { event_type: "superagent_reply", event_payload: { key: "k1" } },
    });
  });

  it("posts a Markdown link as Slack's own link markup", async () => {
    const bodies: unknown[] = [];
    const client = slackClient({
      token: "xoxb-1",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return reply({ ok: true, ts: "11.2" });
      },
    });
    await client.postMessage({
      channel: "C1",
      threadTs: "10.5",
      text: "✅ [PR #12](https://github.com/acme/widgets/pull/12): The README says Hello. See `[x](y)`.",
      key: "k1",
    });
    expect(bodies[0]).toMatchObject({
      text: "✅ <https://github.com/acme/widgets/pull/12|PR #12>: The README says Hello. See `[x](y)`.",
    });
  });

  it("throws the Slack error when the answer is ok false", async () => {
    const client = slackClient({
      token: "xoxb-1",
      fetch: async () => reply({ ok: false, error: "channel_not_found" }),
    });
    await expect(
      client.postMessage({ channel: "C1", threadTs: "10.5", text: "done", key: "k1" }),
    ).rejects.toThrow(/channel_not_found/);
  });

  it("throws on an HTTP error status", async () => {
    const client = slackClient({
      token: "xoxb-1",
      fetch: async () => reply("server broke", 500),
    });
    await expect(
      client.postMessage({ channel: "C1", threadTs: "10.5", text: "done", key: "k1" }),
    ).rejects.toThrow(/500/);
  });

  it("cuts a long error body to its first 200 characters", async () => {
    const client = slackClient({
      token: "xoxb-1",
      fetch: async () => reply("x".repeat(1000), 500),
    });
    const error = await client
      .postMessage({ channel: "C1", threadTs: "10.5", text: "done", key: "k1" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.length).toBeLessThan(300);
  });

  it("uses a custom apiUrl", async () => {
    const urls: string[] = [];
    const client = slackClient({
      token: "xoxb-1",
      apiUrl: "https://slack.example/api",
      fetch: async (url) => {
        urls.push(String(url));
        return reply({ ok: true, ts: "1.1" });
      },
    });
    await client.postMessage({ channel: "C1", threadTs: "1.1", text: "x", key: "k1" });
    expect(urls).toEqual(["https://slack.example/api/chat.postMessage"]);
  });
});

describe("reading the keys of replies already posted", () => {
  const page = (messages: unknown[], next = "") =>
    reply({ ok: true, messages, response_metadata: { next_cursor: next } });
  const sent = (key: string) => ({
    text: "x",
    metadata: { event_type: "superagent_reply", event_payload: { key } },
  });

  it("follows the cursor across pages and keeps only the agent's replies", async () => {
    const queries: string[] = [];
    const client = slackClient({
      token: "xoxb-1",
      fetch: async (url, init) => {
        const query = new URL(String(url));
        queries.push(query.search);
        expect(query.pathname).toBe("/api/conversations.replies");
        expect(init?.method).toBe("GET");
        return query.searchParams.get("cursor") === null
          ? page([{ text: "root" }, sent("a"), { metadata: { event_type: "other" } }], "next-1")
          : page([sent("b")]);
      },
    });
    expect(await client.repliedKeys({ channel: "C1", threadTs: "10.5" })).toEqual(["a", "b"]);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain("include_all_metadata=true");
    expect(queries[0]).toContain("channel=C1");
    expect(queries[1]).toContain("cursor=next-1");
  });

  it("throws on ok false, on an HTTP error and on an answer without messages", async () => {
    const read = (answer: Response) =>
      slackClient({ token: "xoxb-1", fetch: async () => answer }).repliedKeys({
        channel: "C1",
        threadTs: "10.5",
      });
    await expect(read(reply({ ok: false, error: "thread_not_found" }))).rejects.toThrow(
      /thread_not_found/,
    );
    await expect(read(reply("down", 503))).rejects.toThrow(/503/);
    await expect(read(reply({ ok: true }))).rejects.toThrow(/no messages/);
  });
});

describe("slack.users in superagent.yml", () => {
  const base = 'repo: acme/widgets\nmention: "@widget-bot"\nallow: [alice]\n';

  it("maps Slack user ids to lowercase logins", () => {
    const config = parseConfig(`${base}slack:\n  users:\n    U012ABCDEF: OctoCat\n`);
    expect(config.slack).toEqual({ users: { U012ABCDEF: "octocat" } });
    expect(slackLogin(config, "U012ABCDEF")).toBe("octocat");
    expect(slackLogin(config, "U999")).toBeUndefined();
    expect(slackLogin(config, "constructor")).toBeUndefined();
  });

  it("drops malformed entries and a users value that is not a map", () => {
    const config = parseConfig(`${base}slack:\n  users:\n    U1: [a, b]\n    U2: ok\n    U3: ""\n`);
    expect(config.slack).toEqual({ users: { U2: "ok" } });
    expect(parseConfig(`${base}slack:\n  users: [U1]\n`).slack).toEqual({ users: {} });
  });

  it("drops a whitespace-only login and trims the others", () => {
    const config = parseConfig(`${base}slack:\n  users:\n    U1: "  "\n    U2: " Octo "\n`);
    expect(config.slack).toEqual({ users: { U2: "octo" } });
  });

  it("keeps a __proto__ key as an own entry without polluting", () => {
    const config = parseConfig(`${base}slack:\n  users:\n    __proto__: evil\n`);
    expect(Object.hasOwn({}, "evil")).toBe(false);
    expect(slackLogin(config, "__proto__")).toBe("evil");
    expect(slackLogin(parseConfig(`${base}slack:\n  users: {}\n`), "__proto__")).toBeUndefined();
  });

  it("leaves slack undefined without the key", () => {
    const config = parseConfig(base);
    expect(config.slack).toBeUndefined();
    expect(slackLogin(config, "U1")).toBeUndefined();
  });
});

describe("private Slack admission screenshots", () => {
  it("authenticates Slack files and drops credentials on a public redirect", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const client = slackClient({
      token: "private-slack-test",
      fetch: async (input, init) => {
        const url = String(input);
        seen.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        return seen.length === 1
          ? new Response(null, {
              status: 302,
              headers: { location: "https://cdn.example.com/screenshot.png" },
            })
          : new Response(new Uint8Array([137, 80, 78, 71]), {
              headers: { "content-type": "image/png" },
            });
      },
    });
    expect(
      await client.readImage("https://files.slack.com/files-pri/T1-F1/screenshot.png"),
    ).toEqual({ type: "image", data: "iVBORw==", mimeType: "image/png" });
    expect(seen).toEqual([
      {
        url: "https://files.slack.com/files-pri/T1-F1/screenshot.png",
        authorization: "Bearer private-slack-test",
      },
      { url: "https://cdn.example.com/screenshot.png", authorization: null },
    ]);
    await expect(client.readImage("https://example.com/private.png")).rejects.toThrow(
      "files.slack.com",
    );
  });
});
