import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type ConversationId,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repoSessionName } from "../src/github/webhook.ts";
import worker from "../src/index.ts";
import { eventRequestId, MAX_TRIGGER_PAYLOAD_BYTES } from "../src/triggers.ts";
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
  return { repo, call };
}

/** The submissions the root conversation holds under these request ids, read from the session's own storage. */
async function admitted(
  repo: string,
  requestIds: readonly string[],
): Promise<Array<string | undefined>> {
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
  await evictDurableObject(stub);
  const found = await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const harness = await Harness.open(
      await openDurableObjectSqliteStorage(state.storage),
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      return await harness.commit(async (tx) => {
        const each: Array<string | undefined> = [];
        for (const requestId of requestIds) {
          const record = await tx.submissionByRequest(
            ROOT_CONVERSATION_ID as ConversationId,
            requestId,
          );
          each.push(record?.id === undefined ? undefined : String(record.status));
        }
        return each;
      }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return found;
}

describe("trigger routes", () => {
  beforeEach(() => {
    // The bot's run would call its model: nothing here reaches a real provider.
    vi.stubGlobal("fetch", async () => new Response("no network in tests", { status: 503 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("makes a trigger, takes a call with its key once per delivery, and refuses the rest", async () => {
    const { repo, call } = serve();
    const created = await call("/api/triggers", {
      method: "POST",
      body: JSON.stringify({ instruction: "Triage the new Linear issue" }),
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const made = (await created.json()) as Made;
    expect(made.url).toBe(`https://agent.example/api/hooks/${made.trigger.id}`);
    const path = new URL(made.url).pathname;

    // The list shows the trigger, never its key or the key's hash.
    const listed = await (await call("/api/triggers")).text();
    expect(listed).toContain(made.trigger.id);
    expect(listed).not.toContain(made.key);
    expect(listed).not.toContain("keyHash");

    const body = JSON.stringify({ action: "create", type: "Issue", data: { id: "LIN-1" } });
    const post = (headers: Record<string, string>, payload = body, at = path) =>
      call(at, {
        method: "POST",
        body: payload,
        headers: { "Content-Type": "application/json", ...headers },
      });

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

    const first = await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-1" });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ result: "accepted" });
    const retry = await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-1" });
    expect(await retry.json()).toEqual({ result: "duplicate" });
    // A sender that cannot set a header puts the key in the URL.
    const queried = await post({ "X-Webhook-Id": "pd-1" }, body, `${path}?key=${made.key}`);
    expect(await queried.json()).toEqual({ result: "accepted" });

    const event = (deliveryId: string) => ({ source: "webhook", deliveryId, body });
    const [linear, pagerduty, never] = await admitted(repo, [
      await eventRequestId(made.trigger.id, event("d-1")),
      await eventRequestId(made.trigger.id, event("pd-1")),
      await eventRequestId(made.trigger.id, event("d-2")),
    ]);
    expect(linear).toBeDefined();
    expect(pagerduty).toBeDefined();
    expect(never).toBeUndefined();

    // Deleted, it refuses its calls.
    expect((await call(`/api/triggers/${made.trigger.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(`/api/triggers/${made.trigger.id}`, { method: "DELETE" })).status).toBe(404);
    expect(
      (await post({ Authorization: `Bearer ${made.key}`, "Linear-Delivery": "d-3" })).status,
    ).toBe(404);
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
    const strangerInstance = await worker.fetch(
      new Request(
        "https://agent.example/api/hooks/1-0123456789abcdef0123456789abcdef?instance=00000000-0000-4000-8000-000000000000",
        { method: "POST", headers: { Authorization: "Bearer pst_any" }, body: "{}" },
      ),
      env,
    );
    expect(strangerInstance.status).toBe(404);
  });
});
