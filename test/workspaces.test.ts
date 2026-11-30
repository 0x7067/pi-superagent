import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { workspaceApi, workspaceRoute } from "../src/workspace-routes.ts";
import { workspaceDirectory } from "../src/session-index.ts";
import { SETTINGS_KEYS } from "../src/settings.ts";
import { Vault } from "../src/vault.ts";
import { parseServerEventEnvelope, type ServerEvent } from "../src/protocol.ts";
import {
  computerId,
  isWorkspaceId,
  type WorkspaceId,
  workspaceOwner,
  workspaceSessionName,
} from "../src/workspaces.ts";
import { uniqueName } from "./names.ts";

type Listed = {
  readonly id: string;
  readonly title?: string;
  readonly createdAt: number;
  readonly url: string;
  readonly pending?: number;
};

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

async function create(call: ReturnType<typeof as>, body: object = {}): Promise<Listed> {
  const made = await call("/api/workspaces", { method: "POST", body: JSON.stringify(body) });
  expect(made.status).toBe(200);
  return ((await made.json()) as { workspace: Listed }).workspace;
}

describe("workspaces without a repository", () => {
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

  it("migrates old workspace rows and retries the whole schema upgrade if a backfill fails", async () => {
    const directory = env.SESSION_INDEX.getByName(uniqueName("legacy-workspace-directory"));
    const owner = workspaceOwner({ via: "access", email: person() });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    if (!isWorkspaceId(first) || !isWorkspaceId(second))
      throw new Error("Expected two workspace ids");
    await runInDurableObject(directory, (_index, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
        title TEXT, created_at INTEGER NOT NULL
      )`);
      sql.exec(
        "INSERT INTO workspaces (id, owner, created_at) VALUES (?, ?, 100), (?, ?, 200)",
        first,
        owner,
        second,
        owner,
      );
      sql.exec(`CREATE TRIGGER interrupt_backfill BEFORE UPDATE ON workspaces
        BEGIN SELECT RAISE(ABORT, 'Interrupted workspace migration'); END`);
    });

    await expect(Promise.resolve(directory.listWorkspaces(owner))).rejects.toThrow(
      "Interrupted workspace migration",
    );
    const columns = await runInDurableObject(directory, (_index, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TRIGGER interrupt_backfill");
      return sql
        .exec<{ name: string }>("PRAGMA table_info(workspaces)")
        .toArray()
        .map(({ name }) => name);
    });
    expect(columns).toEqual(["id", "owner", "name", "title", "created_at"]);
    expect(await directory.listWorkspaces(owner)).toEqual([
      { id: second, title: "Workspace 2", createdAt: 200 },
      { id: first, title: "My workspace", createdAt: 100 },
    ]);
    await directory.setWorkspacePending(second, 3);
    expect(await directory.ownedWorkspace(owner, second)).toMatchObject({
      title: "Workspace 2",
      pending: 3,
    });
  });

  it("repairs an interrupted legacy backfill without renumbering a workspace already listed", async () => {
    const directory = env.SESSION_INDEX.getByName(uniqueName("partial-workspace-directory"));
    const owner = workspaceOwner({ via: "access", email: person() });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const named = crypto.randomUUID();
    await runInDurableObject(directory, (_index, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
        title TEXT, created_at INTEGER NOT NULL, deleting_at INTEGER,
        pending INTEGER NOT NULL DEFAULT 0, ordinal INTEGER NOT NULL DEFAULT 0
      )`);
      sql.exec(
        `INSERT INTO workspaces (id, owner, created_at, ordinal)
        VALUES (?, ?, 100, 0), (?, ?, 200, 0), (?, ?, 300, 5)`,
        first,
        owner,
        second,
        owner,
        named,
        owner,
      );
    });
    expect(await directory.listWorkspaces(owner)).toEqual([
      { id: named, title: "Workspace 5", createdAt: 300 },
      { id: second, title: "Workspace 7", createdAt: 200 },
      { id: first, title: "Workspace 6", createdAt: 100 },
    ]);
    await evictDurableObject(directory);
    expect((await directory.listWorkspaces(owner)).map(({ title }) => title)).toEqual([
      "Workspace 5",
      "Workspace 7",
      "Workspace 6",
    ]);
  });

  it("names an unnamed workspace by when it was made, and keeps that name when another is named or deleted", async () => {
    const ana = as(person());
    const first = await create(ana);
    const second = await create(ana);
    const third = await create(ana);
    expect([first.title, second.title, third.title]).toEqual([
      "My workspace",
      "Workspace 2",
      "Workspace 3",
    ]);
    // The first goes: the others keep their names, and the next is numbered after them.
    const deleted = await ana(`/api/workspaces/${first.id}`, { method: "DELETE" });
    expect(deleted.status).toBeLessThan(300);
    const fourth = await create(ana);
    const listed = (await (await ana("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(new Map(listed.workspaces.map(({ id, title }) => [id, title]))).toEqual(
      new Map([
        [fourth.id, "Workspace 4"],
        [third.id, "Workspace 3"],
        [second.id, "Workspace 2"],
      ]),
    );
    // Another person's first is their own "My workspace".
    expect((await create(as(person()))).title).toBe("My workspace");
  });

  it("is created by a person, listed for them alone, and reached by no one else", async () => {
    const ana = as(person());
    const bob = as(person());

    const made = await create(ana, { name: "  Trip   planning " });
    expect(made.id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
    expect(made.title).toBe("Trip planning");
    expect(made.url).toBe(`/ws/${made.id}?open=primary`);

    const listed = (await (await ana("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(listed.workspaces.map(({ id }) => id)).toEqual([made.id]);
    const others = (await (await bob("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(others.workspaces).toEqual([]);

    // Another person's workspace does not exist for them, whichever of its routes they ask.
    for (const path of ["", "/sessions", "/config", "/triggers"])
      expect((await bob(`/api/workspaces/${made.id}${path}`)).status).toBe(404);

    // The same request repeated with the client's own id makes nothing new; another person cannot take that id.
    const id = crypto.randomUUID();
    const first = await create(ana, { id, name: "Taxes" });
    const again = await create(ana, { id, name: "Taxes" });
    expect(again).toEqual(first);
    expect(
      (await bob("/api/workspaces", { method: "POST", body: JSON.stringify({ id }) })).status,
    ).toBe(409);
    expect(
      (
        await ana("/api/workspaces", {
          method: "POST",
          body: JSON.stringify({ id: "not-a-uuid" }),
        })
      ).status,
    ).toBe(400);

    // Its one session stands under its name, with no repository.
    const sessions = (await (await ana(`/api/workspaces/${made.id}/sessions`)).json()) as {
      sessions: Array<{ id: string; title: string; repo: string }>;
    };
    expect(sessions.sessions).toEqual([
      expect.objectContaining({ id: "repo", title: "Trip planning", repo: "" }),
    ]);
  });

  it("keeps concurrent first-run retries in one private workspace", async () => {
    const owner = as(person());
    const stranger = as(person());
    const id = crypto.randomUUID();
    const workspace = { id, name: "First run" };
    const made = await Promise.all(Array.from({ length: 24 }, () => create(owner, workspace)));
    expect(made.every((each) => each.id === id && each.url === made[0]?.url)).toBe(true);
    const directory = (await (await owner("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(directory.workspaces).toEqual([made[0]]);

    const path = `/api/workspaces/${id}`;
    const responses = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        index % 2 === 0 ? owner(`${path}/sessions`) : stranger(`${path}/sessions`),
      ),
    );
    expect(responses.map(({ status }) => status)).toEqual(
      Array.from({ length: 24 }, (_, index) => (index % 2 === 0 ? 200 : 404)),
    );
    for (const response of responses.filter((_, index) => index % 2 === 0))
      expect(await response.json()).toMatchObject({
        sessions: [{ id: "repo", title: "First run", repo: "" }],
      });
  });

  async function workspaceWaitingForForm() {
    const ana = as(person());
    const { id } = await create(ana);
    const listed = async () =>
      ((await (await ana("/api/workspaces")).json()) as { workspaces: Listed[] }).workspaces.find(
        (each) => each.id === id,
      );
    // The session opens on its first call.
    expect((await ana(`/api/workspaces/${id}/config`)).status).toBe(200);
    expect(await listed()).not.toHaveProperty("pending");

    // A bot asked for a key through a Secure Form, as an earlier process of the session did.
    if (!isWorkspaceId(id)) throw new Error("Expected a workspace ID");
    const session = env.SESSIONS.getByName(workspaceSessionName(id));
    await runInDurableObject(session, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const storage = await openDurableObjectSqliteStorage(state.storage);
      const harness = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      try {
        await harness.commit(async (tx) => {
          (await tx.doc(Vault)).forms.push({
            id: "form_1",
            kind: "secret",
            conversationId: 1,
            taskId: 1,
            label: "Linear API key",
            reason: "To read the sprint's issues",
            host: "api.linear.app",
            askedAt: 0,
          });
        }, BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    });
    await evictDurableObject(session);

    return {
      id,
      session,
      listed,
      async reopen() {
        expect((await ana(`/api/workspaces/${id}/config`)).status).toBe(200);
      },
    };
  }

  it("counts in the directory what waits for its person, and says nothing while nothing waits", async () => {
    const { reopen, listed } = await workspaceWaitingForForm();
    await reopen();
    await vi.waitFor(async () => expect((await listed())?.pending).toBe(1), { timeout: 10_000 });
  });

  it("repairs a failed workspace pending count on the next alarm", async () => {
    const { id, session, reopen, listed } = await workspaceWaitingForForm();
    const directory = workspaceDirectory(env);
    await runInDurableObject(directory, (_instance, { storage }) => {
      storage.sql.exec("CREATE TABLE interrupted_pending_write (id TEXT PRIMARY KEY)");
      storage.sql
        .exec(`CREATE TRIGGER interrupt_pending_write BEFORE UPDATE OF pending ON workspaces
        WHEN NEW.pending = 1 BEGIN
          INSERT OR IGNORE INTO interrupted_pending_write VALUES (NEW.id);
          SELECT RAISE(FAIL, 'Interrupted pending count write');
        END`);
    });
    try {
      await reopen();
      await vi.waitFor(async () => {
        const failed = await runInDurableObject(directory, (_instance, { storage }) =>
          storage.sql.exec("SELECT id FROM interrupted_pending_write WHERE id = ?", id).toArray(),
        );
        expect(failed).toEqual([{ id }]);
      });
      expect(await listed()).not.toHaveProperty("pending");
    } finally {
      await runInDurableObject(directory, (_instance, { storage }) => {
        storage.sql.exec("DROP TRIGGER interrupt_pending_write");
        storage.sql.exec("DROP TABLE interrupted_pending_write");
      });
    }
    expect(await runDurableObjectAlarm(session)).toBe(true);
    await vi.waitFor(async () => expect((await listed())?.pending).toBe(1), { timeout: 10_000 });
  });

  it("syncs the selected primary bot and falls back when it is hidden or deleted", async () => {
    const owner = as(person());
    const stranger = as(person());
    const { id } = await create(owner);
    const base = `/api/workspaces/${id}`;
    const route = `${base}/primary-bot`;
    const choose = (conversationId: unknown) =>
      owner(route, { method: "PUT", body: JSON.stringify({ conversationId }) });
    const read = async () => (await owner(route)).json();
    expect(await read()).toEqual({ conversationId: 1 });
    expect((await stranger(route)).status).toBe(404);
    expect(
      (await stranger(route, { method: "PUT", body: JSON.stringify({ conversationId: 1 }) }))
        .status,
    ).toBe(404);
    expect((await choose("1")).status).toBe(400);
    expect((await choose(Number.MAX_SAFE_INTEGER)).status).toBe(400);

    const open = async (name: string) => {
      const response = await owner(`${base}/sessions/repo?username=${name}`, {
        headers: { Upgrade: "websocket" },
      });
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      const receive = <Event extends ServerEvent>(accept: (event: ServerEvent) => event is Event) =>
        new Promise<Event>((resolve) => {
          const listen = (message: MessageEvent) => {
            const event = parseServerEventEnvelope(String(message.data));
            if (!accept(event)) return;
            socket.removeEventListener("message", listen);
            resolve(event);
          };
          socket.addEventListener("message", listen);
        });
      const snapshot = (primaryBot: number) =>
        receive(
          (e): e is Extract<ServerEvent, { type: "session.snapshot" }> =>
            e.type === "session.snapshot" && (e.session.primaryBot ?? 1) === primaryBot,
        );
      const send = (command: Record<string, unknown>) => {
        const requestId = crypto.randomUUID();
        const result = receive(
          (e): e is Extract<ServerEvent, { type: "command.result" }> =>
            e.type === "command.result" && e.requestId === requestId,
        );
        socket.send(JSON.stringify({ ...command, requestId }));
        return result;
      };
      const opened = receive(
        (e): e is Extract<ServerEvent, { type: "session.snapshot" }> =>
          e.type === "session.snapshot",
      );
      socket.accept();
      return { socket, snapshot, send, opened: await opened };
    };
    const first = await open("First");
    const second = await open("Second");
    try {
      const bot = async (name: string, members?: number[]) => {
        const result = await first.send({ type: "conversation.create", name, members });
        expect(result.ok).toBe(true);
        if (!result.ok || result.conversationId === undefined) throw new Error("Missing chat");
        return result.conversationId;
      };
      const archive = (conversationId: number, archived: boolean) =>
        first.send({
          type: "conversation.manage",
          conversationId,
          action: { kind: "archive", archived },
        });
      const research = await bot("Research");
      const writer = await bot("Writer");
      const group = await bot("Planning", [research, writer]);
      expect((await choose(group)).status).toBe(400);
      expect(await read()).toEqual({ conversationId: 1 });

      const update = second.snapshot(research);
      expect((await choose(research)).status).toBe(200);
      expect(await read()).toEqual({ conversationId: research });
      expect((await update).session.primaryBot).toBe(research);

      const reconnected = await open("Reconnected");
      expect(reconnected.opened.session.primaryBot).toBe(research);
      reconnected.socket.close(1000, "test complete");

      const fallback = second.snapshot(1);
      expect((await archive(research, true)).ok).toBe(true);
      expect((await fallback).session.primaryBot).toBeUndefined();
      expect(await read()).toEqual({ conversationId: 1 });
      expect((await choose(research)).status).toBe(400);
      expect((await archive(research, false)).ok).toBe(true);
      expect(await read()).toEqual({ conversationId: 1 });

      expect((await choose(writer)).status).toBe(200);
      const afterDelete = second.snapshot(1);
      expect(
        (
          await first.send({
            type: "conversation.manage",
            conversationId: writer,
            action: { kind: "delete" },
          })
        ).ok,
      ).toBe(true);
      expect((await afterDelete).session.conversations.map(({ id }) => id)).not.toContain(writer);
      expect(await read()).toEqual({ conversationId: 1 });
    } finally {
      first.socket.close(1000, "test complete");
      second.socket.close(1000, "test complete");
    }
  });

  it("keeps its settings in the workspace and refuses a key that is not one", async () => {
    const ana = as(person());
    const { id } = await create(ana);

    const empty = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      file: { keys: string[] };
      override?: unknown;
    };
    expect(empty).toEqual({ file: { keys: [...SETTINGS_KEYS] } });

    const set = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "maxDailySpend: 5\nrecord: true" }),
    });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ ok: true, keys: ["maxDailySpend", "record"] });
    const view = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      override: { text: string; keys: string[] };
    };
    expect(view.override).toMatchObject({
      text: "maxDailySpend: 5\nrecord: true",
      keys: ["maxDailySpend", "record"],
    });

    // A repository's keys are no setting of a workspace: the refusal says which and leaves the settings as they were.
    const refused = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "repo: acme/app" }),
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "`repo` is not a setting",
    );
    const bad = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "maxDailySpend: lots" }),
    });
    expect(bad.status).toBe(400);
    const kept = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      override: { keys: string[] };
    };
    expect(kept.override.keys).toEqual(["maxDailySpend", "record"]);

    expect(await (await ana(`/api/workspaces/${id}/config`, { method: "DELETE" })).json()).toEqual({
      ok: true,
    });
    expect(await (await ana(`/api/workspaces/${id}/config`)).json()).toEqual({
      file: { keys: [...SETTINGS_KEYS] },
    });
  });

  it("projects a stored legacy settings document the same way over HTTP and on the session socket", async () => {
    const ana = as(person());
    const { id } = await create(ana);
    const base = `/api/workspaces/${id}`;
    const document = {
      text: "record: true\nrepo: acme/app\nmaxDailySpend: 4",
      by: "earlier owner",
      at: 1_700_000_000_000,
    };
    const session = env.SESSIONS.getByName(workspaceSessionName(id as WorkspaceId));
    expect((await ana(`${base}/config`)).status).toBe(200);
    await runInDurableObject(session, async (_instance, state) => {
      await state.storage.put("config-override", { ...document, retired: true });
    });

    const summary = { by: document.by, at: document.at, keys: ["maxDailySpend", "record"] };
    const view = await ana(`${base}/config`);
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({
      file: { keys: [...SETTINGS_KEYS] },
      override: { text: document.text, ...summary },
    });

    const response = await ana(`${base}/sessions/repo?username=Ana`, {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const snapshot = new Promise<unknown>((resolve) => {
      socket.addEventListener("message", (message) => {
        const event: unknown = JSON.parse(String(message.data));
        if (
          event &&
          typeof event === "object" &&
          "type" in event &&
          event.type === "session.snapshot"
        )
          resolve(event);
      });
    });
    socket.accept();
    try {
      // Check the wire frame before the app decoder can discard extra fields.
      expect(await snapshot).toHaveProperty("session.config", summary);
    } finally {
      socket.close(1000, "test complete");
    }
  });

  it("keeps its weekly spend pool in the workspace: set, read back with its reset, shown in the snapshot, and cleared", async () => {
    const ana = as(person());
    const { id } = await create(ana);
    const spend = async (method: string, body?: unknown) => {
      const response = await ana(`/api/workspaces/${id}/spend`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, json: (await response.json()) as Record<string, any> };
    };
    /** The session snapshot the person's app opens the workspace with. */
    const snapshot = async (): Promise<{ spend?: unknown }> => {
      const response = await ana(`/api/workspaces/${id}/sessions/repo?username=Ana`, {
        headers: { Upgrade: "websocket" },
      });
      const socket = response.webSocket!;
      socket.accept();
      const session = await new Promise<{ spend?: unknown }>((resolve) => {
        socket.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            session?: { spend?: unknown };
          };
          if (frame.type === "session.snapshot") resolve(frame.session!);
        });
      });
      socket.close(1000, "test complete");
      return session;
    };

    // No pool takes no space in the snapshot, and the week's spend is still read back.
    expect((await snapshot()).spend).toBeUndefined();
    const none = await spend("GET");
    expect(none.status).toBe(200);
    expect(none.json).toEqual({ usedUsd: 0, resetAt: expect.any(Number) });
    // The week resets on a Monday at 00:00 UTC.
    expect(new Date(none.json.resetAt).getUTCDay()).toBe(1);
    expect(none.json.resetAt % (24 * 60 * 60_000)).toBe(0);

    expect((await spend("PUT", { usd: -1 })).status).toBe(400);
    expect((await spend("PUT", { usd: "50" })).status).toBe(400);
    const set = await spend("PUT", { usd: 50 });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ ok: true, spend: { usedUsd: 0, poolUsd: 50 } });
    expect((await spend("GET")).json).toMatchObject({ usedUsd: 0, poolUsd: 50 });
    expect((await snapshot()).spend).toEqual({
      usedUsd: 0,
      poolUsd: 50,
      resetAt: none.json.resetAt,
    });

    expect((await spend("DELETE")).status).toBe(200);
    expect((await spend("GET")).json).toEqual({ usedUsd: 0, resetAt: none.json.resetAt });
    expect((await snapshot()).spend).toBeUndefined();
  });

  it("answers its apps, Library, voice notes and browser under its own path, for its person alone", async () => {
    const ana = as(person());
    const bob = as(person());
    const { id } = await create(ana);

    const apps = await ana(`/api/workspaces/${id}/apps`);
    expect(apps.status).toBe(200);
    expect(await apps.json()).toMatchObject({ connectors: [], mcp: [] });
    // An item the Library does not hold opens nothing.
    expect((await ana(`/api/workspaces/${id}/pages/nothing`)).status).toBe(404);
    // A voice note is a POST of its recording.
    expect((await ana(`/api/workspaces/${id}/voice-notes`)).status).toBe(405);
    // The browser's take-over page is under the workspace's path, with its trailing slash.
    const bare = await ana(`/api/workspaces/${id}/computer`);
    expect(bare.status).toBe(308);
    expect(new URL(bare.headers.get("Location")!, "https://example.com").pathname).toBe(
      `/api/workspaces/${id}/computer/`,
    );
    // With the slash, the page itself, whose screen loads from `screen/` beside it.
    const page = await ana(`/api/workspaces/${id}/computer/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toMatch(/^text\/html/u);
    expect(await page.text()).toContain('src="screen/"');
    for (const path of ["/spend", "/apps", "/pages/nothing", "/voice-notes", "/computer/"])
      expect((await bob(`/api/workspaces/${id}${path}`)).status).toBe(404);
  });

  it("answers Settings → Computer for its person alone, and says so when the computer cannot be reached", async () => {
    const ana = as(person());
    const bob = as(person());
    const { id } = await create(ana);

    // The test's sandbox Worker refuses every call but `destroy`: the view says the computer did not answer, and a
    // recovery fails with its reason rather than claiming it ran.
    const view = await ana(`/api/workspaces/${id}/machine`);
    expect(view.status).toBe(200);
    expect(((await view.json()) as { error?: string }).error).toMatch(/did not answer/u);
    const refused = await ana(`/api/workspaces/${id}/machine/recover`, { method: "POST" });
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ ok: false });
    // A reset reaches the workspace's own computer, and says who reset it.
    const key = env.SESSIONS.idFromName(workspaceSessionName(id as WorkspaceId)).toString();
    const nimbus = env.NIMBUS_SESSION.getByName(
      `superagent:agent:${computerId(key)}`,
    ) as unknown as { destroyed(): Promise<string | undefined> };
    const reset = await ana(`/api/workspaces/${id}/machine/reset`, { method: "POST" });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ ok: true });
    expect(await nimbus.destroyed()).toMatch(/^reset by .+ in Settings$/u);
    for (const action of ["recover", "reset"])
      expect((await ana(`/api/workspaces/${id}/machine/${action}`)).status).toBe(405);
    expect((await ana(`/api/workspaces/${id}/machine/update`, { method: "POST" })).status).toBe(
      404,
    );
    // Another person's computer is not found, and a page on another origin cannot reset it.
    expect((await bob(`/api/workspaces/${id}/machine`)).status).toBe(404);
    expect(
      (
        await ana(`/api/workspaces/${id}/machine/reset`, {
          method: "POST",
          headers: { Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
  });

  it("names itself in a trigger's URL, and a call with the key reaches its bot", async () => {
    const ana = as(person());
    const { id } = await create(ana);

    const created = await ana(`/api/workspaces/${id}/triggers`, {
      method: "POST",
      body: JSON.stringify({ instruction: "Summarize the new order" }),
    });
    expect(created.status).toBe(200);
    const made = (await created.json()) as { url: string; key: string };
    const url = new URL(made.url);
    expect(url.searchParams.get("workspace")).toBe(id);

    const call = (search: string) =>
      worker.fetch(
        new Request(`https://agent.example${url.pathname}${search}`, {
          method: "POST",
          body: JSON.stringify({ order: 7 }),
          headers: { Authorization: `Bearer ${made.key}`, "Content-Type": "application/json" },
        }),
        env,
      );
    const accepted = await call(url.search);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ result: "accepted" });
    // A workspace nobody created opens no session.
    expect((await call(`?workspace=${crypto.randomUUID()}`)).status).toBe(404);
  });

  it("answers the Worker's own route for the signed-in caller", async () => {
    const created = await worker.fetch(
      new Request("https://agent.example/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ name: "Home" }),
      }),
      env,
    );
    expect(created.status).toBe(200);
    const { workspace } = (await created.json()) as { workspace: Listed };
    const listed = (await (
      await worker.fetch(new Request("https://agent.example/api/workspaces"), env)
    ).json()) as { workspaces: Listed[] };
    expect(listed.workspaces.map(({ id }) => id)).toContain(workspace.id);
    // A page on another origin cannot make one in the person's name.
    const forged = await worker.fetch(
      new Request("https://agent.example/api/workspaces", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: "{}",
      }),
      env,
    );
    expect(forged.status).toBe(403);
  });
});
