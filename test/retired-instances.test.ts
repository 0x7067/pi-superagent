import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { configure, createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/computer.ts";
import { sqlitePageStore } from "../src/pages-store.ts";
import { createChat, PersonChat } from "../src/person-chat.ts";
import {
  instanceDirectory,
  retireInstances,
  sessionIndex,
  templateStore,
} from "../src/session-index.ts";
import { type BotTemplate, newTemplateCode } from "../src/templates.ts";
import { workspaceApi, workspaceRoute } from "../src/workspace-routes.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

/**
 * Shared instances are retired. What earlier versions stored of each one — its directory row and the repository it
 * reserved, its own index with its GitHub App's credentials and model sign-ins, its session's chats, pages and
 * routines, its computer and browser profile, the templates its bots shared and its email address — is erased as a
 * deleted workspace is, by the directory that listed it, and nothing of it answers afterwards.
 */

const model = { provider: "faux", modelId: "faux-1" } as const;

/** The work items' document as an older version stored it; only the fields an erasure reads. */
const StoredWorkItems = defineDoc<{
  items: Record<string, { conversationId: number; sandboxId: string; sandbox?: string }>;
}>({
  kind: "app.work-items",
  version: 3,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => false,
});

type FakeLinux = {
  destroyed(): Promise<string[] | undefined>;
  unavailable(on: boolean): Promise<void>;
};
const linux = (id: string) => env.LINUX_SANDBOX.getByName(id) as unknown as FakeLinux;
const AT = Date.parse("2026-11-21T12:00:00.000Z");

const template = (name: string): BotTemplate => ({
  version: 1,
  name,
  picture: "📈",
  instructions: [],
  skills: [],
  routines: [],
});

/** The names an instance's session, index, computer and browser go by. */
const names = (id: string) => {
  const session = `instance:${id}`;
  const key = env.SESSIONS.idFromName(session).toString();
  return {
    session,
    stub: env.SESSIONS.getByName(session),
    index: env.SESSION_INDEX.getByName(session),
    nimbus: env.NIMBUS_SESSION.getByName(`superagent:agent:${computerId(key)}`) as unknown as {
      destroyed(): Promise<string | undefined>;
      unavailable(on: boolean): Promise<void>;
    },
    browser: env.BROWSER.getByName(computerId(key)) as unknown as {
      wasReset(): Promise<boolean | undefined>;
    },
  };
};

/** Everything a Durable Object's own storage holds: its keys, its tables and its alarm. */
const stored = (stub: DurableObjectStub) =>
  runInDurableObject(stub, async (_instance, state) => ({
    keys: [...(await state.storage.list()).keys()],
    tables: state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .toArray()
      .map(({ name }) => name),
    alarm: await state.storage.getAlarm(),
  }));

/**
 * An instance that finished its setup and was used, as an earlier version left it: a bot answered in its main
 * conversation, a bot of it was shared before the template store recorded a template's source, its session armed its
 * heartbeat, and its index holds its GitHub App's setup, its model sign-in and its session row. Written before the directory lists it, so the session opens
 * nothing of its own meanwhile.
 */
async function seedUsedInstance(id: string, legacyCode: string): Promise<void> {
  const { stub, index } = names(id);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
    const models = createModels();
    models.setProvider(faux.provider);
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      sessionKey: state.id.toString(),
      sandboxes: new MemorySandboxes().provider,
      pages: sqlitePageStore(state.storage),
    });
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(storage, { ...agent.options, models }, BACKGROUND_CONTEXT);
    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await harness.commit(async (tx) => {
        await agent.configureMain(tx, root.id);
        await configure(tx, root.id, { model });
        const bot = await createChat(tx, { name: "Releases", picture: "📈" });
        (await tx.doc(PersonChat, bot.id)).shared = legacyCode;
      }, BACKGROUND_CONTEXT);
      const settled = await (
        await root.submit({ type: "input", content: "Check the release." }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      expect(settled.status).toBe("done");
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
    await state.storage.setAlarm(AT + 60_000);
  });
  await evictDurableObject(stub);
  await runInDurableObject(index, async (actor, state) => {
    await state.storage.put("github-setup", { kind: "connected", revision: "r1" });
    await state.storage.put("finished-setup", { selection: model });
    await state.storage.put("inference-credential:opencode-go", { type: "api_key", key: "sk" });
    actor.touch("repo", AT);
  });
}

/** The instance directory as an earlier version kept it: the instances, and the repositories finished ones reserved. */
async function list(...instances: { id: string; repository?: number }[]): Promise<void> {
  await runInDurableObject(instanceDirectory(env), (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS instances_by_owner ON instances (owner, created_at)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS instance_repositories (id TEXT PRIMARY KEY, repository INTEGER NOT NULL UNIQUE)",
    );
    for (const [at, { id, repository }] of instances.entries()) {
      sql.exec("INSERT INTO instances VALUES (?, ?, ?)", id, "owner-subject", AT + at);
      if (repository !== undefined)
        sql.exec("INSERT INTO instance_repositories VALUES (?, ?)", id, repository);
    }
  });
}

const person = () => `${uniqueName("person")}@example.com`;

const asPerson = (email: string) => (path: string, init?: RequestInit) =>
  workspaceApi(
    new Request(`https://agent.example${path}`, init),
    env,
    { ok: true, via: "access", email },
    workspaceRoute.exec(path)!,
  );

const refusal = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => "answered",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("retiring the shared instances", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "no network in tests" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    );
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    // Each test lists its own instances; what one leaves must not reach the next.
    await runInDurableObject(instanceDirectory(env), (_instance, state) =>
      state.storage.deleteAll(),
    );
  });

  it("erases every instance an earlier version stored, used or never finished, and leaves the rest", async () => {
    const used = crypto.randomUUID();
    const unfinished = crypto.randomUUID();
    const legacyCode = newTemplateCode();
    await env.SESSION_INDEX.getByName("templates").putTemplate(
      legacyCode,
      JSON.stringify(template("Releases")),
      AT,
    );
    await seedUsedInstance(used, legacyCode);
    const shared = await templateStore(env, names(used).session).put(template("Shared"));
    const local = await sessionIndex(env).emailAddress(names(used).session, "releases", AT);
    // The setup a person began and never finished: its index holds the GitHub App it was connecting.
    await runInDurableObject(names(unfinished).index, async (_instance, state) => {
      await state.storage.put("github-setup", { kind: "pending", revision: "r0" });
    });
    // A person's own workspace, which is not an instance, and the template it shared.
    const ana = asPerson(person());
    const made = await ana("/api/workspaces", { method: "POST", body: "{}" });
    const workspace = ((await made.json()) as { workspace: { id: string } }).workspace.id;
    const kept = await templateStore(env, `workspace:${workspace}`).put(template("Kept"));
    await list({ id: used, repository: 19 }, { id: unfinished });

    // An instance's own heartbeat, from before, wakes it to nothing: it runs nothing and arms nothing.
    await runDurableObjectAlarm(names(used).stub);
    expect((await stored(names(used).stub)).alarm).toBeNull();
    expect(await refusal(names(used).stub.configView())).toBe("This workspace was deleted");

    // A new version's first request asks; the directory's alarm erases.
    await retireInstances(env);
    expect(await instanceDirectory(env).retireInstances()).toBe(2);
    expect(await runDurableObjectAlarm(instanceDirectory(env))).toBe(true);

    for (const id of [used, unfinished]) {
      const { stub, index, nimbus, browser } = names(id);
      expect(await stored(stub)).toEqual({ keys: [], tables: [], alarm: null });
      // Its index held its GitHub App and its model sign-in: nothing of it is left.
      expect((await stored(index)).keys).toEqual([]);
      expect(
        await runInDurableObject(index, (_instance, state) =>
          state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM sessions").one(),
        ),
      ).toEqual({ count: 0 });
      expect(await nimbus.destroyed()).toBe("This workspace was deleted");
      expect(await browser.wasReset()).toBe(true);
      // Its session opens nothing again.
      expect(await refusal(stub.configView())).toBe("This workspace was deleted");
    }
    const templates = templateStore(env);
    expect(await templates.get(shared)).toBeUndefined();
    expect(await templates.get(legacyCode)).toBeUndefined();
    expect(await templates.get(kept)).toMatchObject({ name: "Kept" });
    expect(await sessionIndex(env).emailWorkspace(local)).toBeUndefined();
    // The directory is empty: no instance, no reserved repository, nothing to wake it.
    expect(await stored(instanceDirectory(env))).toEqual({
      keys: [],
      tables: ["sessions"],
      alarm: null,
    });
    expect(await instanceDirectory(env).retireInstances()).toBe(0);
    // A person's workspace is untouched.
    expect((await ana(`/api/workspaces/${workspace}/config`)).status).toBe(200);
  });

  it("tries again later when an instance cannot be released yet, and finishes", async () => {
    const id = crypto.randomUUID();
    const { stub, nimbus } = names(id);
    await list({ id });
    await nimbus.unavailable(true);

    expect(await instanceDirectory(env).retireInstances()).toBe(1);
    await runDurableObjectAlarm(instanceDirectory(env));
    // Still listed, and the alarm comes back for it; meanwhile its session refuses every call.
    expect(await instanceDirectory(env).instanceRetiring(id)).toBe(true);
    expect((await stored(instanceDirectory(env))).alarm).not.toBeNull();
    expect(await refusal(stub.configView())).toBe("This workspace was deleted");

    await nimbus.unavailable(false);
    await runDurableObjectAlarm(instanceDirectory(env));
    expect(await instanceDirectory(env).instanceRetiring(id)).toBe(false);
    expect(await nimbus.destroyed()).toBe("This workspace was deleted");
    expect(await stored(stub)).toEqual({ keys: [], tables: [], alarm: null });
  });

  it("keeps an instance listed, its work item's Linux sandbox counted, until that sandbox is destroyed", async () => {
    const id = crypto.randomUUID();
    const box = uniqueName("box");
    const { stub } = names(id);
    // A work item ran in a Linux sandbox, and only the work-item document still names it: its conversation is gone.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const harness = await Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        { models: createModels(), registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      try {
        await harness.root(BACKGROUND_CONTEXT);
        await harness.commit(async (tx) => {
          (await tx.doc(StoredWorkItems)).items["1"] = {
            conversationId: 9_999,
            sandboxId: box,
            sandbox: "linux",
          };
        }, BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    });
    await evictDurableObject(stub);
    await list({ id });
    await linux(box).unavailable(true);

    expect(await instanceDirectory(env).retireInstances()).toBe(1);
    await runDurableObjectAlarm(instanceDirectory(env));
    // Still listed, so the Linux report still asks it, and it still counts the sandbox it has to release.
    expect(await instanceDirectory(env).instanceRetiring(id)).toBe(true);
    expect(await stub.linuxSandboxes()).toEqual({ remaining: 1 });
    expect(await linux(box).destroyed()).toBeUndefined();

    await linux(box).unavailable(false);
    await runDurableObjectAlarm(instanceDirectory(env));
    expect(await linux(box).destroyed()).not.toBeUndefined();
    expect(await instanceDirectory(env).instanceRetiring(id)).toBe(false);
    expect(await stored(stub)).toEqual({ keys: [], tables: [], alarm: null });
  });

  it("answers at once on a deployment that never had an instance", async () => {
    expect(await instanceDirectory(env).retireInstances()).toBe(0);
    expect((await stored(instanceDirectory(env))).alarm).toBeNull();
  });
});
