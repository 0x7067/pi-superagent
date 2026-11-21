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
import { configure, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/computer.ts";
import { repoSessionName } from "../src/github/webhook.ts";
import worker from "../src/index.ts";
import { sqlitePageStore } from "../src/pages-store.ts";
import type { LibraryItemSummary } from "../src/protocol.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

const model = { provider: "faux", modelId: "faux-1" } as const;
const encode = (text: string) => new TextEncoder().encode(text);

/**
 * A bot publishes a page in the session's Durable Object, through its own harness beside the Session's, as an earlier
 * process would have; the Session then reopens with the deployment's agent, whose computer tests cannot reach.
 */
async function publishInSession(repo: string): Promise<void> {
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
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
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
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
    expect(await (await get(link)).text()).toContain("<h1>Launch</h1>");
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
