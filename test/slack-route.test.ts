import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { uniqueName } from "./names.ts";

const SECRET = "signing-secret";
const NOW_MS = 1_800_000_000_000;

async function sign(timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );
  return `v0=${[...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Signed at the instant the test fixed for the Worker's clock. */
async function post(body: unknown, options: { secret?: string; badSignature?: boolean } = {}) {
  const text = JSON.stringify(body);
  const timestamp = String(NOW_MS / 1000);
  const signature = options.badSignature === true ? "v0=00" : await sign(timestamp, text);
  const served = {
    ...env,
    GITHUB_REPO: `acme/${uniqueName("widgets")}`,
    SLACK_SIGNING_SECRET: options.secret ?? SECRET,
  };
  return worker.fetch(
    new Request("https://example.com/api/slack/events", {
      method: "POST",
      body: text,
      headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature },
    }),
    served,
  );
}

describe("POST /api/slack/events", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a bad signature and an unset secret", async () => {
    const challenge = { type: "url_verification", challenge: "abc" };
    expect((await post(challenge, { badSignature: true })).status).toBe(401);
    expect((await post(challenge, { secret: "" })).status).toBe(401);
  });

  it("echoes the challenge", async () => {
    const response = await post({ type: "url_verification", challenge: "abc" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "abc" });
  });

  it("answers a valid mention at once", async () => {
    const response = await post({
      type: "event_callback",
      event_id: "Ev1",
      team_id: "T1",
      event: {
        type: "app_mention",
        channel: "C1",
        user: "U1",
        text: "<@UBOT> hello",
        ts: "100.1",
      },
    });
    expect(response.status).toBe(200);
  });

  it("answers 200 for an event it ignores", async () => {
    const response = await post({ type: "event_callback", event: { type: "reaction_added" } });
    expect(response.status).toBe(200);
  });

  it("ignores an event when no bot token is configured, without throwing", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("slack-no-token"));
    expect(
      await stub.slack({
        kind: "mention",
        eventId: "Ev1",
        team: "T1",
        channel: "C1",
        user: "U1",
        text: "<@UBOT> hello",
        ts: "100.1",
        threadTs: "100.1",
      }),
    ).toEqual({ result: "ignored: slack not configured" });
  });
});
