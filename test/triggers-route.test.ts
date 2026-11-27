import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { triggerCall } from "../src/trigger-routes.ts";
import type { WorkspaceLookupEnv } from "../src/workspace-session.ts";
import { BACKLOG_RETRY_SECONDS, MAX_TRIGGER_PAYLOAD_BYTES } from "../src/triggers.ts";
import { uniqueName } from "./names.ts";

type Made = {
  readonly trigger: { readonly id: string; readonly instruction: string };
  readonly key: string;
  readonly url: string;
};

/** A Worker serving a repository of its own, so each test has a workspace no other test touched. */
function serve() {
  const repo = `acme/${uniqueName("triggers")}`;
  const served = { ...env, GITHUB_REPO: repo };
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://agent.example${path}`, init), served);
  return { call };
}

describe("trigger routes", () => {
  beforeEach(() => {
    // The bot's run would call its model: nothing here reaches a real provider. A plain refusal of the request ends the
    // run at once, where a server error would keep it retrying; it names no quota, so the session keeps spending.
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "no network in tests" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A served workspace with one trigger a person made, and a sender's POST to it. */
  const withTrigger = async (limits: Record<string, unknown> = {}) => {
    const { call } = serve();
    const created = await call("/api/triggers", {
      method: "POST",
      body: JSON.stringify({ instruction: "Triage the new Linear issue", ...limits }),
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const made = (await created.json()) as Made;
    expect(made.url).toBe(`https://agent.example/api/hooks/${made.trigger.id}`);
    const path = new URL(made.url).pathname;
    const body = JSON.stringify({ action: "create", type: "Issue", data: { id: "LIN-1" } });
    const post = (headers: Record<string, string>, payload = body, at = path) =>
      call(at, {
        method: "POST",
        body: payload,
        headers: { "Content-Type": "application/json", ...headers },
      });
    return { call, made, path, body, post };
  };

  it("makes and lists a trigger without its key, and refuses a call without the key, too big, or for another", async () => {
    const { call, made, path, body, post } = await withTrigger();

    // The list shows the trigger, never its key or the key's hash.
    const listed = await (await call("/api/triggers")).text();
    expect(listed).toContain(made.trigger.id);
    expect(listed).not.toContain(made.key);
    expect(listed).not.toContain("keyHash");

    expect((await post({})).status).toBe(401);
    expect((await post({ Authorization: "Bearer pst_wrong" })).status).toBe(401);
    expect(
      (
        await post(
          { Authorization: `Bearer ${made.key}` },
          body,
          "/api/hooks/1-0123456789abcdef0123456789abcdef",
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(
          { Authorization: `Bearer ${made.key}` },
          "x".repeat(MAX_TRIGGER_PAYLOAD_BYTES + 1),
        )
      ).status,
    ).toBe(413);
    expect((await call(path)).status).toBe(405);
  });

  it("takes a call with its key once per delivery, and refuses calls once the trigger is deleted", async () => {
    const { call, made, path, body, post } = await withTrigger();
    const first = await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-1" });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ result: "accepted" });
    const retry = await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-1" });
    expect(await retry.json()).toEqual({ result: "duplicate" });
    // A sender that cannot set a header puts the key in the URL.
    const queried = await post({ "X-Webhook-Id": "pd-1" }, body, `${path}?key=${made.key}`);
    expect(await queried.json()).toEqual({ result: "accepted" });

    // A retry finding its event already admitted is what proves the admission: the session's own record answered it.
    const requeried = await post({ "X-Webhook-Id": "pd-1" }, body, `${path}?key=${made.key}`);
    expect(await requeried.json()).toEqual({ result: "duplicate" });

    // Deleted, it refuses its calls.
    expect((await call(`/api/triggers/${made.trigger.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(`/api/triggers/${made.trigger.id}`, { method: "DELETE" })).status).toBe(404);
    expect(
      (await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-3" })).status,
    ).toBe(404);
  });

  it("answers a call its trigger's match turns away as received and ignored, and refuses limits it cannot keep", async () => {
    const { call, made, post } = await withTrigger({
      match: { path: "$.data.priority", equals: "1" },
      until: "2099-01-01T00:00:00Z",
    });
    const auth = { Authorization: `Bearer ${made.key}` };
    const low = await post(
      { ...auth, "Linear-Delivery": "d-1" },
      JSON.stringify({ data: { priority: 3 } }),
    );
    expect(low.status).toBe(200);
    expect(await low.json()).toEqual({ result: "ignored" });
    const urgent = await post(
      { ...auth, "Linear-Delivery": "d-2" },
      JSON.stringify({ data: { priority: 1 } }),
    );
    expect(await urgent.json()).toEqual({ result: "accepted" });

    for (const limits of [
      { match: { path: "data.priority", equals: "1" } },
      { match: {} },
      { until: "2020-01-01T00:00:00Z" },
      { until: "tomorrow" },
      { batchMinutes: 0 },
      { batchMinutes: "60" },
    ])
      expect(
        (
          await call("/api/triggers", {
            method: "POST",
            body: JSON.stringify({ instruction: "Anything", ...limits }),
          })
        ).status,
      ).toBe(400);
  });

  it("makes a trigger with the workflow a person names, and refuses one that names no skill", async () => {
    const { call, made } = await withTrigger({ workflow: "triage" });
    const listed = (await (await call("/api/triggers")).json()) as {
      readonly triggers: readonly { readonly id: string; readonly workflow?: string }[];
    };
    expect(listed.triggers.find(({ id }) => id === made.trigger.id)?.workflow).toBe("triage");
    for (const workflow of [5, "../triage", ""])
      expect(
        (
          await call("/api/triggers", {
            method: "POST",
            body: JSON.stringify({ instruction: "Anything", workflow }),
          })
        ).status,
      ).toBe(400);
  });

  it("answers 429 with Retry-After while the trigger's bot holds all the events it may, so the sender retries", async () => {
    const session = { hook: async () => ({ kind: "busy" }) };
    const answered = await triggerCall(
      new Request("https://agent.example/api/hooks/1-0123456789abcdef0123456789abcdef", {
        method: "POST",
        headers: { Authorization: "Bearer pst_any" },
        body: "{}",
      }),
      {
        GITHUB_REPO: "acme/busy",
        SESSIONS: { getByName: () => session },
      } as unknown as WorkspaceLookupEnv,
      "1-0123456789abcdef0123456789abcdef",
    );
    expect(answered.status).toBe(429);
    expect(answered.headers.get("Retry-After")).toBe(String(BACKLOG_RETRY_SECONDS));
  });

  it("refuses a trigger on a conversation that is not a bot, and a call for a workspace that is not served", async () => {
    const { call } = serve();
    const refused = await call("/api/triggers", {
      method: "POST",
      body: JSON.stringify({ instruction: "Anything", conversationId: 999 }),
    });
    expect(refused.status).toBe(400);
    const unserved = await worker.fetch(
      new Request("https://agent.example/api/hooks/1-0123456789abcdef0123456789abcdef", {
        method: "POST",
        headers: { Authorization: "Bearer pst_any" },
        body: "{}",
      }),
      { ...env, GITHUB_REPO: "" },
    );
    expect(unserved.status).toBe(404);
    const strangerWorkspace = await worker.fetch(
      new Request(
        "https://agent.example/api/hooks/1-0123456789abcdef0123456789abcdef?workspace=00000000-0000-4000-8000-000000000000",
        { method: "POST", headers: { Authorization: "Bearer pst_any" }, body: "{}" },
      ),
      env,
    );
    expect(strangerWorkspace.status).toBe(404);
  });
});
