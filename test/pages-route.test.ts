import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  configure,
  type ConversationId,
  type ConversationView,
  type EntryRecord,
  Harness,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { parkedApprovals } from "../src/approvals.ts";
import { createAgent, createChatHarnessOptions } from "../src/chat.ts";
import { computerId } from "../src/computer.ts";
import { repoSessionName } from "../src/workspaces.ts";
import worker from "../src/index.ts";
import { sqlitePageStore } from "../src/pages-store.ts";
import { type LibraryItemSummary, PERSON_INPUT_KIND, personInput } from "../src/protocol.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

const model = { provider: "faux", modelId: "faux-1" } as const;
const encode = (text: string) => new TextEncoder().encode(text);

/**
 * A bot publishes a page in the session's Durable Object, through its own harness beside the Session's, as an earlier
 * process would have; the Session then reopens with the deployment's agent, whose computer tests cannot reach.
 */
async function publishInSession(
  repo: string,
  options: {
    readonly embed?: boolean;
    /** Then a routine asks to turn Auto Review off, a call that waits on a card: its task id is returned. */
    readonly park?: boolean;
  } = {},
): Promise<number | undefined> {
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
  const parked = await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("publish_page", {
            title: "Launch tracker",
            path: "tracker",
            ...(options.embed === true ? { embed: true } : {}),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("It is in the Library.")]),
      fauxAssistantMessage([fauxToolCall("approval_rules", { action: "auto_review", on: false })], {
        stopReason: "toolUse",
      }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const sandboxes = new MemorySandboxes();
    // The Session made its main conversation and pointed it at its computer when it opened: the seed's agent uses that.
    const sessionKey = state.id.toString();
    sandboxes.files.set(
      computerId(sessionKey),
      new Map([
        [
          "/home/user/tracker/index.html",
          encode('<link rel="stylesheet" href="style.css"><h1>Launch</h1>'),
        ],
        ["/home/user/tracker/style.css", encode("h1 { color: teal }")],
      ]),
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
      }, BACKGROUND_CONTEXT);
      const settled = await (
        await root.submit({ type: "input", content: "Make a launch tracker." }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      expect(settled.status).toBe("done");
      if (options.park !== true) return undefined;
      await root.submit(
        {
          type: "input",
          content: "Scheduled instruction due now: turn Auto Review off",
          requestId: "routine",
        },
        BACKGROUND_CONTEXT,
      );
      for (;;) {
        const next = new Promise<void>((resolve) => {
          const observation = harness.observeCommits({
            advance: () => {
              observation.detach();
              resolve();
            },
            end: () => resolve(),
          });
        });
        const [card] = await harness.commit(
          (tx) => parkedApprovals(tx, root.id),
          BACKGROUND_CONTEXT,
        );
        if (card !== undefined) return card.taskId as number;
        await next;
      }
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return parked;
}

/** The calls of the session's main conversation still waiting on a card, read beside the live Session. */
async function parkedInSession(repo: string): Promise<number[]> {
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
  const parked = await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const harness = await Harness.open(
      await openDurableObjectSqliteStorage(state.storage),
      createChatHarnessOptions(),
      BACKGROUND_CONTEXT,
    );
    try {
      return await harness.commit(
        (tx) => parkedApprovals(tx, 1 as ConversationId),
        BACKGROUND_CONTEXT,
      );
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return parked.map(({ taskId }) => taskId as number);
}

/** The session's socket, as the app holds it: the Library it lists, and its answers to the Library's actions. */
async function connect(repo: string) {
  const response = await worker.fetch(
    new Request("https://app.example/api/sessions/repo?username=Tester", {
      headers: { Upgrade: "websocket" },
    }),
    { ...env, GITHUB_REPO: repo },
  );
  const socket = response.webSocket!;
  const frames: Record<string, unknown>[] = [];
  const waiting: (() => void)[] = [];
  /** Each conversation's view as the frames so far leave it. */
  const views = new Map<number, ConversationView>();
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (frame.type === "conversation.view")
      views.set(frame.conversationId as number, frame.view as ConversationView);
    if (frame.type === "conversation.ops")
      views.set(
        frame.conversationId as number,
        applyImmutable(views.get(frame.conversationId as number), frame.ops as Op[]),
      );
    frames.push(frame);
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
  let requests = 0;
  return {
    library: snapshot.session.library ?? [],
    /** Sends an action; one that changes the Library answers with the Library the session sends after it. */
    manage: async (itemId: string, action: "share" | "unshare" | "remove", changes = true) => {
      const requestId = `library-${++requests}`;
      const seen = frames.length;
      socket.send(JSON.stringify({ type: "library.manage", requestId, itemId, action }));
      const result = await until(
        (frame) => frame.type === "command.result" && frame.requestId === requestId,
      );
      expect(result.ok).toBe(true);
      if (!changes) return undefined;
      const update = (await until(
        (frame) => frame.type === "session.library" && frames.indexOf(frame) >= seen,
      )) as { library: LibraryItemSummary[] };
      return update.library;
    },
    /** Asks for the grant an embedded page is framed from, as the app does over its socket, and answers the result. */
    grant: async (itemId: string, requestId: string) => {
      socket.send(JSON.stringify({ type: "library.grant", requestId, itemId }));
      return until((frame) => frame.type === "command.result" && frame.requestId === requestId);
    },
    /** Sends what an embedded page proposed, as the person's press in the app does, and answers the session's result. */
    sendFromPage: async (page: string, content: string, requestId: string) => {
      socket.send(
        JSON.stringify({ type: "prompt.submit", requestId, conversationId: 1, content, page }),
      );
      return until((frame) => frame.type === "command.result" && frame.requestId === requestId);
    },
    /** The entries of a conversation's view once `match` holds for them. */
    entriesWhen: async (
      conversationId: number,
      match: (entries: readonly EntryRecord[]) => boolean,
    ) => {
      for (;;) {
        const entries = views.get(conversationId)?.entries ?? [];
        if (match(entries)) return entries;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
    close: () => socket.close(),
  };
}

describe("a published page on the Worker", () => {
  it("opens for the signed-in person, shares by link, stops when unshared and goes when removed", async () => {
    const repo = `acme/${uniqueName("pages")}`;
    await publishInSession(repo);
    const served = { ...env, GITHUB_REPO: repo };
    // Signed in only through the admin token: a request without it is a stranger's.
    const signedIn = { ...served, AUTH: "", ADMIN_TOKEN: "admin-secret" };
    const get = (path: string, as = signedIn, headers: HeadersInit = {}) =>
      worker.fetch(new Request(`https://app.example${path}`, { headers, redirect: "manual" }), as);

    const app = await connect(repo);
    const [item] = app.library;
    expect(item).toMatchObject({
      kind: "page",
      title: "Launch tracker",
      conversationId: 1,
      bot: "Main",
      open: `/api/pages/${item!.id}`,
    });
    expect(item!.shared).toBeUndefined();
    // Not embedded: no message draws it, and it has no bridge to its bot.
    expect(item!.embed).toBeUndefined();
    expect(await app.sendFromPage(item!.id, "Mark step 2 done", "plain-1")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });

    // A stranger cannot open it; the person's sign-in gets a grant on the public path.
    expect((await get(item!.open)).status).toBe(401);
    const opened = await get(item!.open, signedIn, { Authorization: "Bearer admin-secret" });
    expect(opened.status).toBe(303);
    const grant = opened.headers.get("Location")!;
    expect(grant).toMatch(new RegExp(`^/api/p/repo/${item!.id}\\.\\d+\\.[\\w-]+/$`, "u"));

    // The page and its stylesheet load from the grant with no credentials, though the computer is unreachable now.
    const page = await get(grant);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<h1>Launch</h1>");
    expect(page.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("Content-Security-Policy")).toMatch(/^sandbox allow-scripts/u);
    expect(page.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    // The app's own message may frame it.
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    const style = await get(`${grant}style.css`);
    expect(await style.text()).toBe("h1 { color: teal }");
    expect(style.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect((await get(`${grant}..%2F..%2Fstyle.css`)).status).toBe(404);
    expect((await get(grant.slice(0, -1))).headers.get("Location")).toBe(grant);
    expect((await get(`/api/p/repo/${item!.id}.1.forged/`)).status).toBe(404);

    // Shared: a link anyone opens.
    const [shared] = (await app.manage(item!.id, "share")) ?? [];
    expect(shared!.shared).toMatch(/^\/api\/p\/repo\/[\w-]{43}\/$/u);
    const link = shared!.shared!;
    const sharedPage = await get(link);
    expect(await sharedPage.text()).toContain("<h1>Launch</h1>");
    // Shared, nothing frames it, the app included: a page opened by its link has no channel to the bot.
    expect(sharedPage.headers.get("Content-Security-Policy")).toMatch(/^sandbox allow-scripts/u);
    expect(sharedPage.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(sharedPage.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // Sharing again changes nothing: the link stays.
    await app.manage(item!.id, "share", false);
    expect((await get(link)).status).toBe(200);

    // Unshared: the link stops at once, the person still opens it, and a new share is a new link.
    expect((await app.manage(item!.id, "unshare"))?.[0]!.shared).toBeUndefined();
    expect((await get(link)).status).toBe(404);
    expect((await get(grant)).status).toBe(200);
    expect((await app.manage(item!.id, "share"))?.[0]!.shared).not.toBe(link);

    // Removed: nothing opens it, and its files leave the session's storage.
    expect(await app.manage(item!.id, "remove")).toEqual([]);
    expect((await get(grant)).status).toBe(404);
    expect((await get(item!.open, signedIn, { Authorization: "Bearer admin-secret" })).status).toBe(
      404,
    );
    const rows = await runInDurableObject(
      env.SESSIONS.getByName(repoSessionName(repo)),
      (_instance, state) =>
        state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM page_files`).one()
          .count,
    );
    expect(rows).toBe(0);
    app.close();
  });

  it("frames an embedded page from a grant the app's own socket asks for, with no cookie or token on the frame", async () => {
    const repo = `acme/${uniqueName("embed-grant")}`;
    await publishInSession(repo, { embed: true });
    const app = await connect(repo);
    const [item] = app.library;
    // The revision it serves: a later publish has a larger one, so the app draws the frame again.
    expect(item!.version).toBeGreaterThan(0);

    const answered = (await app.grant(item!.id, "grant-1")) as { ok: boolean; grant?: string };
    expect(answered.ok).toBe(true);
    expect(answered.grant).toMatch(new RegExp(`^/api/p/repo/${item!.id}\\.\\d+\\.[\\w-]+/$`, "u"));
    // The grant opens the page with no credentials at all, as a native app's frame asks for it: the Worker here
    // demands a sign-in, and the frame's request carries none.
    const signInDemanded = { ...env, GITHUB_REPO: repo, AUTH: "", ADMIN_TOKEN: "admin-secret" };
    const page = await worker.fetch(
      new Request(`https://app.example${answered.grant!}`),
      signInDemanded,
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<h1>Launch</h1>");
    // An item the Library does not hold has no grant.
    expect(await app.grant("p999", "grant-2")).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    app.close();
  });

  it("gives an embedded page's message, which the person sent, to its bot, marked as from the page, once", async () => {
    const repo = `acme/${uniqueName("embed")}`;
    await publishInSession(repo, { embed: true });
    const app = await connect(repo);
    const [item] = app.library;
    expect(item).toMatchObject({ kind: "page", conversationId: 1, embed: true });

    const sent = await app.sendFromPage(item!.id, "Mark step 2 done", "page-1");
    expect(sent).toMatchObject({ ok: true, conversationId: 1 });
    const fromPage = (entries: readonly EntryRecord[]) =>
      entries.filter((entry) => personInput(entry)?.page !== undefined);
    const [entry] = fromPage(await app.entriesWhen(1, (entries) => fromPage(entries).length > 0));
    expect(entry!.kind).toBe(PERSON_INPUT_KIND);
    expect(personInput(entry)).toMatchObject({
      author: "Tester",
      text: "Mark step 2 done",
      page: { id: item!.id, title: "Launch tracker" },
    });
    // The bot reads it marked as the page's, not as the person's own words.
    const [message] = (entry!.model ?? []) as readonly { role: string; content: unknown }[];
    expect(message?.role).toBe("user");
    expect(String(message?.content)).toMatch(
      new RegExp(
        `^\\[From the page ${item!.id} "Launch tracker", sent by Tester\\]\\nMark step 2 done\\n`,
        "u",
      ),
    );

    // The same press delivered twice is one message; a page the Library does not hold takes none.
    expect(await app.sendFromPage(item!.id, "Mark step 2 done", "page-1")).toMatchObject({
      ok: true,
      submissionId: (sent as { submissionId: unknown }).submissionId,
    });
    expect(await app.sendFromPage("p999", "Mark step 2 done", "page-2")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(fromPage(await app.entriesWhen(1, () => true))).toHaveLength(1);
    app.close();
  });

  it("closes none of the bot's open cards with a message from its embedded page", async () => {
    const repo = `acme/${uniqueName("embed-card")}`;
    const taskId = await publishInSession(repo, { embed: true, park: true });
    const app = await connect(repo);
    const [item] = app.library;
    expect(await app.sendFromPage(item!.id, "Approve it", "page-1")).toMatchObject({ ok: true });
    app.close();
    // A message of the person's own closes the card; the page's leaves it waiting for the person.
    expect(await parkedInSession(repo)).toEqual([taskId]);
  });

  it("answers a link to a workspace or page that does not exist with nothing", async () => {
    const served = { ...env, GITHUB_REPO: `acme/${uniqueName("no-pages")}` };
    const get = (path: string) => worker.fetch(new Request(`https://app.example${path}`), served);
    expect((await get(`/api/p/repo/${"x".repeat(43)}/`)).status).toBe(404);
    expect((await get(`/api/p/not-a-workspace/${"x".repeat(43)}/`)).status).toBe(404);
    expect(
      (await get(`/api/p/00000000-0000-4000-8000-000000000000/${"x".repeat(43)}/`)).status,
    ).toBe(404);
  });
});
