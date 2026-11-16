import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { repoSessionName } from "../src/github/webhook.ts";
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
async function post(
  body: unknown,
  options: { secret?: string; badSignature?: boolean; repo?: string } = {},
) {
  const text = JSON.stringify(body);
  const timestamp = String(NOW_MS / 1000);
  const signature = options.badSignature === true ? "v0=00" : await sign(timestamp, text);
  const served = {
    ...env,
    GITHUB_REPO: options.repo ?? `acme/${uniqueName("widgets")}`,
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
    vi.unstubAllGlobals();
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

  it("answers 500 when the event could not be taken, claims nothing, and takes it on redelivery", async () => {
    const repo = `acme/${uniqueName("widgets")}`;
    let reads = 0;
    vi.stubGlobal("fetch", async (input: string) => {
      if (!String(input).includes("/contents/.pi/superagent.yml")) {
        return new Response("{}", { status: 404 });
      }
      // The first read of the team's config fails, as GitHub does when it is down.
      return reads++ === 0
        ? new Response("down", { status: 503 })
        : new Response(
            `repo: ${repo}\nmention: "@widget-bot"\nallow: [alice]\ndryRun: true\nslack:\n  users:\n    U1: alice\n`,
          );
    });
    const stub = env.SESSIONS.getByName(repoSessionName(repo));
    const keys = ["GITHUB_REPO", "GITHUB_TOKEN", "SLACK_BOT_TOKEN"] as const;
    const set = async (values: Record<(typeof keys)[number], string | undefined>) =>
      runInDurableObject(stub, async (instance) => {
        const held = (instance as unknown as { env: Record<string, string | undefined> }).env;
        for (const key of keys) held[key] = values[key];
      });
    const saved = Object.fromEntries(keys.map((key) => [key, Reflect.get(env, key)]));
    await set({ GITHUB_REPO: repo, GITHUB_TOKEN: "test-token", SLACK_BOT_TOKEN: "xoxb-1" });
    await evictDurableObject(stub);
    try {
      const event = {
        type: "event_callback",
        event_id: "Ev1",
        team_id: "T1",
        event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> hi", ts: "1.1" },
      };
      const first = await post(event, { repo });
      expect(first.status).toBe(500);
      expect(await first.json()).toEqual({ error: "event not taken" });
      // The 500 is the failed read of the team's config, not an earlier refusal: one read was made, and it failed.
      expect(reads).toBe(1);
      const second = await post(event, { repo });
      expect(second.status).toBe(200);
      expect(reads).toBe(2);
      // Nothing was claimed by the failed delivery: the redelivery opens the item instead of finding a duplicate.
      expect(await second.json()).toEqual({ result: "dry-run" });
      expect(await (await post(event, { repo })).json()).toEqual({ result: "duplicate" });
    } finally {
      await set({
        GITHUB_REPO: saved.GITHUB_REPO,
        GITHUB_TOKEN: saved.GITHUB_TOKEN,
        SLACK_BOT_TOKEN: saved.SLACK_BOT_TOKEN,
      });
    }
  });
});
