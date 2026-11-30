import { templateStore } from "../src/template-store.ts";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { configure, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/computer.ts";
import worker from "../src/index.ts";
import { sqlitePageStore } from "../src/pages-store.ts";
import { createChat, PersonChat } from "../src/person-chat.ts";
import type { LibraryItemSummary } from "../src/protocol.ts";
import { sessionIndex, workspaceDirectory } from "../src/session-index.ts";
import { type BotTemplate, newTemplateCode } from "../src/templates.ts";
import { workspaceApi, workspaceRoute } from "../src/workspace-routes.ts";
import { repoSessionName, workspaceSessionName, type WorkspaceId } from "../src/workspaces.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

/**
 * Deleting a workspace a person created erases everything it holds, as Grok Bot's deletion does
 * (https://docs.x.ai/grok-bot/bots#delete-a-bot, https://docs.x.ai/grok-bot/faq#how-do-i-delete-my-grok-bot-account):
 * its chats, memory, routines and settings, its triggers and their keys, its pages and their links, its sealed
 * secrets, its computer, its browser's sign-ins, its email address and the templates its bots shared.
 */

const model = { provider: "faux", modelId: "faux-1" } as const;
/** When the seeded records say they were written. */
const AT = Date.parse("2026-11-21T12:00:00.000Z");
const encode = (text: string) => new TextEncoder().encode(text);

/** The workspace routes as one signed-in person calls them. */
const as =
  (email: string) =>
  (path: string, init?: RequestInit): Promise<Response> => {
    const match = workspaceRoute.exec(new URL(`https://agent.example${path}`).pathname);
    if (match === null) throw new Error(`${path} is not a workspace route`);
    return workspaceApi(
      new Request(`https://agent.example${path}`, init),
      env,
      { ok: true, via: "access", email },
      match,
    );
  };

const person = () => `${uniqueName("person")}@example.com`;

async function create(call: ReturnType<typeof as>): Promise<WorkspaceId> {
  const made = await call("/api/workspaces", { method: "POST", body: "{}" });
  expect(made.status).toBe(200);
  return ((await made.json()) as { workspace: { id: WorkspaceId } }).workspace.id;
}

/**
 * What a call to a Durable Object answered when it was refused: the message, read off the RPC promise at once, since
 * matching on that promise itself would make further pipelined calls whose refusals nobody handles.
 */
const refusal = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => "answered",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

const remove = (call: ReturnType<typeof as>, id: string) =>
  call(`/api/workspaces/${id}`, { method: "DELETE" });

const template = (name: string): BotTemplate => ({
  version: 1,
  name,
  picture: "📈",
  instructions: [],
  skills: [],
  routines: [],
});

/** The names a workspace's session and its computer go by. */
const names = (id: WorkspaceId) => {
  const session = workspaceSessionName(id);
  const key = env.SESSIONS.idFromName(session).toString();
  return {
    session,
    stub: env.SESSIONS.getByName(session),
    nimbus: env.NIMBUS_SESSION.getByName(`superagent:agent:${computerId(key)}`) as unknown as {
      destroyed(): Promise<string | undefined>;
      unavailable(on: boolean): Promise<void>;
    },
    browser: env.BROWSER.getByName(computerId(key)) as unknown as {
      wasReset(): Promise<boolean | undefined>;
    },
  };
};

/**
 * A bot of the workspace publishes a page, and a bot of it was shared as a template before the template store
 * recorded where a template came from, through a harness beside the Session's, as an earlier process would have.
 */
async function seedWorkspace(id: WorkspaceId, legacyCode: string): Promise<void> {
  const { stub } = names(id);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("publish_page", { title: "Launch tracker", path: "tracker" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("It is in the Library.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const sandboxes = new MemorySandboxes();
    const sessionKey = state.id.toString();
    sandboxes.files.set(
      computerId(sessionKey),
      new Map([["/home/user/tracker/index.html", encode("<h1>Launch</h1>")]]),
    );
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      sessionKey,
      sandboxes: sandboxes.provider,
      pages: sqlitePageStore(state.storage),
    });
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(storage, { ...agent.options, models }, BACKGROUND_CONTEXT);
    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await harness.commit(async (tx) => {
        await agent.configureMain(tx, root.id);
        await configure(tx, root.id, { model });
        const bot = await createChat(tx, { name: "Invoices", picture: "📈" });
        (await tx.doc(PersonChat, bot.id)).shared = legacyCode;
      }, BACKGROUND_CONTEXT);
      const settled = await (
        await root.submit({ type: "input", content: "Make a launch tracker." }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      expect(settled.status).toBe("done");
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
}

/** The workspace's socket, as the app holds it: its Library, and a share of one of its items. */
async function shareFirstPage(call: ReturnType<typeof as>, id: WorkspaceId): Promise<string> {
  const response = await call(`/api/workspaces/${id}/sessions/repo?username=Ana`, {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket!;
  const frames: Record<string, unknown>[] = [];
  const waiting: (() => void)[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    for (const wake of waiting.splice(0)) wake();
  });
  socket.accept();
  const until = async (match: (frame: Record<string, unknown>) => boolean) => {
    for (let seen = 0; ;) {
      const found = frames.slice(seen).find(match);
      if (found !== undefined) return found;
      seen = frames.length;
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };
  const snapshot = (await until((frame) => frame.type === "session.snapshot")) as {
    session: { library?: LibraryItemSummary[] };
  };
  const [item] = snapshot.session.library ?? [];
  socket.send(
    JSON.stringify({
      type: "library.manage",
      requestId: "share-1",
      itemId: item!.id,
      action: "share",
    }),
  );
  const update = (await until(
    (frame) =>
      frame.type === "session.library" &&
      (frame.library as LibraryItemSummary[])[0]?.shared !== undefined,
  )) as { library: LibraryItemSummary[] };
  socket.close(1000, "test complete");
  return update.library[0]!.shared!;
}

/** Everything the session's own storage holds: its keys, its tables with their rows, and its alarm. */
async function stored(id: WorkspaceId) {
  return runInDurableObject(names(id).stub, async (_instance, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .toArray()
      .map(({ name }) => name);
    return {
      keys: [...(await state.storage.list()).keys()],
      tables,
      alarm: await state.storage.getAlarm(),
    };
  });
}

describe("deleting a workspace", () => {
  beforeEach(() => {
    // A bot's run would call its model: nothing here reaches a real provider.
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

  it("erases everything it holds, and nothing of it answers afterwards", async () => {
    const ana = as(person());
    const id = await create(ana);
    const other = await create(ana);
    const { session, stub, nimbus, browser } = names(id);

    // What it holds: a page shared by link, a trigger and its key, settings, a spend pool, an email address, a
    // template a bot shared now and one shared before the store recorded where it came from, and its own index.
    const legacyCode = newTemplateCode();
    await env.SESSION_INDEX.getByName("templates").putTemplate(
      legacyCode,
      JSON.stringify(template("Invoices")),
      AT,
    );
    await seedWorkspace(id, legacyCode);
    const link = await shareFirstPage(ana, id);
    const page = () => worker.fetch(new Request(`https://agent.example${link}`), env);
    expect((await page()).status).toBe(200);

    const made = (await (
      await ana(`/api/workspaces/${id}/triggers`, {
        method: "POST",
        body: JSON.stringify({ instruction: "Summarize the new order" }),
      })
    ).json()) as { url: string; key: string };
    const hook = () =>
      worker.fetch(
        new Request(made.url.replace(/^https?:\/\/[^/]+/u, "https://agent.example"), {
          method: "POST",
          body: JSON.stringify({ order: 7 }),
          headers: { Authorization: `Bearer ${made.key}`, "Content-Type": "application/json" },
        }),
        env,
      );
    expect((await hook()).status).toBe(200);

    expect(
      (
        await ana(`/api/workspaces/${id}/config`, {
          method: "PUT",
          body: JSON.stringify({ text: "maxDailySpend: 5" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await ana(`/api/workspaces/${id}/spend`, {
          method: "PUT",
          body: JSON.stringify({ usd: 50 }),
        })
      ).status,
    ).toBe(200);
    const local = await sessionIndex(env).emailAddress(session, "bots", AT);
    const shared = await templateStore(env, session).put(template("Launch"));
    // Another workspace's template is that workspace's: a deletion here leaves it.
    const kept = await templateStore(env, workspaceSessionName(other)).put(template("Kept"));
    await env.SESSION_INDEX.getByName(`workspace:${id}`).touch("repo", AT);
    expect((await stored(id)).keys.length).toBeGreaterThan(0);

    const deleted = await remove(ana, id);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });

    // The person's list no longer shows it, and none of its routes answers.
    const listed = (await (await ana("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    expect(listed.workspaces.map(({ id: each }) => each)).toEqual([other]);
    for (const path of ["", "/sessions", "/config", "/triggers", "/spend", "/apps"])
      expect((await ana(`/api/workspaces/${id}${path}`)).status).toBe(404);
    // Its trigger, its Slack events URL and its page link stop working.
    expect((await hook()).status).toBe(404);
    const slack = await worker.fetch(
      new Request(`https://agent.example/api/hooks/slack?workspace=${id}`, {
        method: "POST",
        body: JSON.stringify({ type: "url_verification", challenge: "c" }),
        headers: { "Content-Type": "application/json" },
      }),
      env,
    );
    expect(slack.status).toBe(404);
    expect((await page()).status).toBe(404);
    // Its computer is destroyed, and its browser stopped without saving and its saved profile deleted.
    expect(await nimbus.destroyed()).toBe("This workspace was deleted");
    expect(await browser.wasReset()).toBe(true);
    // Its templates' links stop working; another workspace's stays.
    const templates = templateStore(env);
    expect(await templates.get(shared)).toBeUndefined();
    expect(await templates.get(legacyCode)).toBeUndefined();
    expect(await templates.get(kept)).toMatchObject({ name: "Kept" });
    // Mail to its address is refused, as to one that never existed.
    expect(await sessionIndex(env).emailWorkspace(local)).toBeUndefined();
    // Its own index holds nothing.
    expect(
      await runInDurableObject(env.SESSION_INDEX.getByName(`workspace:${id}`), (_instance, state) =>
        state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM sessions").one(),
      ),
    ).toEqual({ count: 0 });
    // Its storage is empty, its sealed secrets with it, and nothing wakes it.
    expect(await stored(id)).toEqual({ keys: [], tables: [], alarm: null });

    // A call that reached the session before the deletion and arrives after it is refused, and writes nothing.
    expect(await refusal(stub.configView())).toBe("This workspace was deleted");
    expect(await refusal(stub.setConfigOverride({ text: "record: true", by: "ana" }))).toBe(
      "This workspace was deleted",
    );
    expect(await stored(id)).toEqual({ keys: [], tables: [], alarm: null });
    // The other workspace is untouched.
    expect((await ana(`/api/workspaces/${other}/config`)).status).toBe(200);
  });

  it("answers a repeated delete: the same while it runs, not found once it is done", async () => {
    const ana = as(person());
    const id = await create(ana);
    const [first, second] = await Promise.all([remove(ana, id), remove(ana, id)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await remove(ana, id)).status).toBe(404);
    expect(await workspaceDirectory(env).workspaceState(id)).toBe("absent");
    // A create request replayed after the deletion does not bring the id back.
    expect(
      (await ana("/api/workspaces", { method: "POST", body: JSON.stringify({ id }) })).status,
    ).toBe(409);
  });

  it("runs nothing of a workspace whose deletion began before its session opened, until it is erased", async () => {
    const ana = as(person());
    const id = await create(ana);
    const { stub } = names(id);
    // Opened once, so its heartbeat is armed, then evicted with its deletion marked and its erasure not yet run.
    expect(
      (
        await ana(`/api/workspaces/${id}/config`, {
          method: "PUT",
          body: JSON.stringify({ text: "maxDailySpend: 5" }),
        })
      ).status,
    ).toBe(200);
    await evictDurableObject(stub);
    await runInDurableObject(workspaceDirectory(env), (_instance, state) => {
      state.storage.sql.exec("UPDATE workspaces SET deleting_at = ? WHERE id = ?", AT, id);
    });
    // Its alarm resumes nothing and arms nothing again, and every call is refused.
    await runDurableObjectAlarm(stub);
    expect((await stored(id)).alarm).toBeNull();
    expect(await refusal(stub.configView())).toBe("This workspace was deleted");
    // The erasure, when it comes, finds it and finishes.
    expect((await remove(ana, id)).status).toBe(200);
    expect(await stored(id)).toEqual({ keys: [], tables: [], alarm: null });
  });

  it("is gone from every route at once when its computer cannot be released, and finished later", async () => {
    const ana = as(person());
    const id = await create(ana);
    const { stub, nimbus } = names(id);
    expect(
      (
        await ana(`/api/workspaces/${id}/config`, {
          method: "PUT",
          body: JSON.stringify({ text: "maxDailySpend: 5" }),
        })
      ).status,
    ).toBe(200);
    await nimbus.unavailable(true);

    const pending = await remove(ana, id);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ deleted: false });
    // Mid-delete, nothing reaches it: not the list, not its routes, not a trigger or a page, not the session itself.
    expect(
      ((await (await ana("/api/workspaces")).json()) as { workspaces: { id: string }[] })
        .workspaces,
    ).toEqual([]);
    expect((await ana(`/api/workspaces/${id}/config`)).status).toBe(404);
    expect(await workspaceDirectory(env).hasWorkspace(id)).toBe(false);
    expect(await refusal(stub.configView())).toBe("This workspace was deleted");
    // Its storage records what is left to release, nothing wakes it, and it opens nothing.
    await evictDurableObject(stub);
    const left = await stored(id);
    expect(left.keys).toContain("workspace-erasure");
    expect(left.alarm).toBeNull();
    expect(await refusal(stub.configView())).toBe("This workspace was deleted");
    // Asking again while it cannot finish answers the same; another person cannot ask.
    expect((await remove(ana, id)).status).toBe(202);
    expect((await remove(as(person()), id)).status).toBe(404);

    // The directory's alarm finishes it once the computer can be released.
    await nimbus.unavailable(false);
    await runDurableObjectAlarm(workspaceDirectory(env));
    expect(await workspaceDirectory(env).workspaceState(id)).toBe("absent");
    expect(await nimbus.destroyed()).toBe("This workspace was deleted");
    expect(await stored(id)).toEqual({ keys: [], tables: [], alarm: null });
    expect((await remove(ana, id)).status).toBe(404);
  });

  it.each([
    {
      trigger: "repeat DELETE",
      rearm: async (ana: ReturnType<typeof as>, id: WorkspaceId) => {
        expect((await remove(ana, id)).status).toBe(202);
      },
    },
    {
      trigger: "directory startup",
      rearm: () => evictDurableObject(workspaceDirectory(env)),
    },
  ])("rearms a marked workspace deletion whose alarm was lost on $trigger", async ({ rearm }) => {
    const ana = as(person());
    const id = await create(ana);
    const { nimbus } = names(id);
    const directory = workspaceDirectory(env);
    await nimbus.unavailable(true);
    // An earlier Worker could persist this marker before scheduling the directory alarm.
    await runInDurableObject(directory, async (_instance, state) => {
      state.storage.sql.exec("UPDATE workspaces SET deleting_at = ? WHERE id = ?", AT, id);
      await state.storage.deleteAlarm();
    });

    await rearm(ana, id);
    expect(await directory.workspaceState(id)).toBe("deleting");
    await nimbus.unavailable(false);
    expect(await runDurableObjectAlarm(directory)).toBe(true);
    expect(await directory.workspaceState(id)).toBe("absent");
    expect(await stored(id)).toEqual({ keys: [], tables: [], alarm: null });
  });

  it("rolls back the erasure alarm when the directory cannot mark a workspace", async () => {
    const ana = as(person());
    const id = await create(ana);
    const directory = workspaceDirectory(env);
    await runInDurableObject(directory, async (_instance, state) => {
      await state.storage.deleteAlarm();
      state.storage.sql
        .exec(`CREATE TRIGGER reject_erasure_marker BEFORE UPDATE OF deleting_at ON workspaces
        BEGIN SELECT RAISE(ABORT, 'test marker update failed'); END`);
    });

    expect(await refusal(remove(ana, id))).toContain("test marker update failed");
    expect(await directory.workspaceState(id)).toBe("live");
    expect(await runDurableObjectAlarm(directory)).toBe(false);
    await runInDurableObject(directory, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER reject_erasure_marker");
    });
    expect((await remove(ana, id)).status).toBe(200);
  });

  it("is refused for a person it does not belong to, and for the repository's workspace", async () => {
    const ana = as(person());
    const bob = as(person());
    const id = await create(ana);

    expect((await remove(bob, id)).status).toBe(404);
    expect(await workspaceDirectory(env).workspaceState(id)).toBe("live");
    expect((await ana(`/api/workspaces/${id}/config`)).status).toBe(200);
    // The repository's workspace, and an id nobody created, are no workspace of this list.
    expect((await remove(ana, "repo")).status).toBe(404);
    expect((await remove(ana, crypto.randomUUID())).status).toBe(404);
    // Nor does their session erase itself when asked.
    expect(
      await refusal(
        env.SESSIONS.getByName(repoSessionName(`acme/${uniqueName("kept")}`)).eraseWorkspace(),
      ),
    ).toBe("Only a workspace a person created can be deleted");
  });
});
