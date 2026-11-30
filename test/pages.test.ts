import { GRANT_TTL_MS } from "../src/protocol.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/workspaces.ts";
import {
  embeddedPage,
  Library,
  resolveCapability,
  signGrant,
  snapshotPath,
  type LibraryValue,
} from "../src/pages.ts";
import { MemoryPages } from "./memory-pages.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

const effectivePrompt = (messages: readonly Message[]): string => {
  const sections = new Map<string, string>();
  for (const message of messages) {
    if ((message.role as string) !== "system") continue;
    const system = message as Extract<Message, { role: "system" }>;
    for (const [key, text] of Object.entries(system.sections ?? {})) {
      if (text === null) sections.delete(key);
      else sections.set(key, text);
    }
  }
  return [...sections.values()].join("\n");
};

async function openWorkspace(script: FauxResponseStep[]) {
  const faux = fauxProvider();
  faux.setResponses(script);
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const pages = new MemoryPages();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
    pages,
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const computer = (path: string, content: string): void => {
    let files = sandboxes.files.get(computerId("test"));
    if (files === undefined) sandboxes.files.set(computerId("test"), (files = new Map()));
    files.set(`/home/user/${path}`, encode(content));
  };
  const library = async () => (await harness.snapshot(Library, context))?.items ?? [];
  return {
    harness,
    pages,
    computer,
    library,
    chat: () => harness.createConversation({ ownership: { kind: "ownerless" } }, context),
    root: await harness.root(context),
  };
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

const call = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** Answers after reading the tool's result, so a test can assert what the model was told. */
const reading =
  (results: string[]): FauxResponseStep =>
  (request) => {
    results.push(textOf(request.messages.findLast((message) => message.role === "toolResult")!));
    return fauxAssistantMessage([fauxText("Done.")]);
  };

describe("a bot's pages", () => {
  it("snapshots a directory into the Library, leaves out hidden files and dependencies, and lists it for every bot", async () => {
    let otherPrompt = "";
    const world = await openWorkspace([
      call("publish_page", { title: "Signups, last 30 days", path: "reports/signups" }),
      fauxAssistantMessage([fauxText("It is in the Library.")]),
      (request) => {
        otherPrompt = effectivePrompt(request.messages);
        return fauxAssistantMessage([fauxText("I see it.")]);
      },
    ]);
    world.computer("reports/signups/index.html", "<h1>Signups</h1><script src=app.js></script>");
    world.computer("reports/signups/app.js", "console.log(1)");
    world.computer("reports/signups/data/days.json", "[1,2,3]");
    world.computer("reports/signups/.cache/x", "hidden");
    world.computer("reports/signups/node_modules/lib/index.js", "dependency");
    await say(world.root, "Build a dashboard of signups.");

    const [item] = await world.library();
    expect(item).toMatchObject({
      kind: "page",
      title: "Signups, last 30 days",
      conversationId: 1,
      source: "/home/user/reports/signups",
      entry: "index.html",
      files: 3,
    });
    const stored = world.pages.versions.get(`${item!.id} ${item!.version}`);
    expect([...(stored?.keys() ?? [])].toSorted()).toEqual([
      "app.js",
      "data/days.json",
      "index.html",
    ]);
    expect(stored?.get("index.html")?.type).toBe("text/html; charset=utf-8");
    expect(stored?.get("data/days.json")?.type).toBe("application/json; charset=utf-8");

    const other = await world.chat();
    await say(other, "What is in the Library?");
    expect(otherPrompt).toContain(`- ${item!.id} (page, bot 1): Signups, last 30 days`);
    await world.harness.close(context);
  });

  it("keeps the published version when the computer's files change, until the bot publishes again", async () => {
    const results: string[] = [];
    let id = "";
    const world = await openWorkspace([
      call("publish_page", { title: "Quotes", path: "quotes.html" }),
      fauxAssistantMessage([fauxText("Published.")]),
      () => call("publish_page", { title: "Quotes, revised", path: "quotes.html", item: id }),
      reading(results),
    ]);
    world.computer("quotes.html", "<p>first</p>");
    await say(world.root, "Make a page comparing the quotes.");
    const [first] = await world.library();
    id = first!.id;

    world.computer("quotes.html", "<p>second</p>");
    expect(
      decode(world.pages.versions.get(`${id} ${first!.version}`)?.get("quotes.html")?.bytes),
    ).toBe("<p>first</p>");

    await say(world.root, "Update the page.");
    const items = await world.library();
    expect(items).toHaveLength(1);
    const [updated] = items;
    expect(updated).toMatchObject({ id, title: "Quotes, revised", entry: "quotes.html" });
    expect(updated!.version).not.toBe(first!.version);
    // The earlier version is gone: one item keeps one snapshot.
    expect([...world.pages.versions.keys()]).toEqual([`${id} ${updated!.version}`]);
    expect(
      decode(world.pages.versions.get(`${id} ${updated!.version}`)?.get("quotes.html")?.bytes),
    ).toBe("<p>second</p>");
    expect(results[0]).toMatch(new RegExp(`^Published ${id} again`, "u"));
    await world.harness.close(context);
  });

  it("lets a later publish of the same page stand over an older call that commits after it", async () => {
    const results: string[] = [];
    let id = "";
    const world = await openWorkspace([
      call("publish_page", { title: "Quotes", path: "quotes.html" }),
      fauxAssistantMessage([fauxText("Published.")]),
      () => call("publish_page", { title: "Quotes, stale", path: "quotes.html", item: id }),
      reading(results),
    ]);
    world.computer("quotes.html", "<p>first</p>");
    await say(world.root, "Make a page comparing the quotes.");
    const [first] = await world.library();
    id = first!.id;
    // A publish from a later call committed while this one was reading the computer: its version is newer.
    const later = first!.version + 1_000;
    await world.pages.put(id, later, [
      { path: "quotes.html", type: "text/html; charset=utf-8", bytes: encode("<p>later</p>") },
    ]);
    await world.harness.commit(async (tx) => {
      const item = (await tx.doc(Library)).items[0]!;
      item.version = later;
    }, context);

    await say(world.root, "Update the page.");
    expect(results[0]).toBe(
      `Not published: ${id} was published again since this call began; that version stands.`,
    );
    const [kept] = await world.library();
    expect(kept).toMatchObject({ version: later, title: "Quotes" });
    // Only the standing version's files remain.
    expect([...world.pages.versions.keys()]).toEqual([`${id} ${later}`]);
    await world.harness.close(context);
  });

  it("refuses what is not a page and keeps nothing of it", async () => {
    const results: string[] = [];
    const world = await openWorkspace([
      call("publish_page", { title: "Notes", path: "notes.txt" }),
      reading(results),
      call("publish_page", { title: "Site", path: "site" }),
      reading(results),
      call("publish_page", { title: "Gone", path: "missing" }),
      reading(results),
      call("publish_page", { title: "Other", path: "site", item: "p999" }),
      reading(results),
    ]);
    world.computer("notes.txt", "plain");
    world.computer("site/about.html", "<p>no index</p>");
    for (const request of ["one", "two", "three", "four"]) await say(world.root, request);
    expect(results).toEqual([
      "Not published: A page is an HTML file, or a directory with index.html at its top.",
      "Not published: site has no index.html at its top.",
      "Not published: missing does not exist on the computer.",
      "Not published: the Library has no item p999.",
    ]);
    expect(await world.library()).toEqual([]);
    expect(world.pages.versions.size).toBe(0);
    await world.harness.close(context);
  });

  it("saves a file a bot made as a result of its own kind", async () => {
    const world = await openWorkspace([
      call("save_result", { title: "Reconciled transactions", path: "out/transactions.csv" }),
      fauxAssistantMessage([fauxText("Saved.")]),
    ]);
    world.computer("out/transactions.csv", "date,amount\n2026-11-01,12\n");
    await say(world.root, "Reconcile the spreadsheet and give me a CSV.");
    const [item] = await world.library();
    expect(item).toMatchObject({ kind: "file", entry: "transactions.csv", files: 1 });
    expect(
      world.pages.versions.get(`${item!.id} ${item!.version}`)?.get("transactions.csv")?.type,
    ).toBe("text/csv; charset=utf-8");
    await world.harness.close(context);
  });

  it("keeps embed as an attribute of the page until the bot publishes it with embed off, and reads a page without it unchanged", async () => {
    let id = "";
    let prompt = "";
    const publish =
      (args: Record<string, string | boolean>): FauxResponseStep =>
      () =>
        fauxAssistantMessage(
          [fauxToolCall("publish_page", { ...args, ...(id === "" ? {} : { item: id }) })],
          { stopReason: "toolUse" },
        );
    const done = fauxAssistantMessage([fauxText("Done.")]);
    const world = await openWorkspace([
      publish({ title: "Launch checklist", path: "check.html", embed: true }),
      done,
      publish({ title: "Launch checklist", path: "check.html" }),
      done,
      publish({ title: "Launch checklist", path: "check.html", embed: false }),
      done,
      call("publish_page", { title: "Plain", path: "plain.html" }),
      (request) => {
        prompt = effectivePrompt(request.messages);
        return done;
      },
    ]);
    world.computer("check.html", "<button>Done</button>");
    world.computer("plain.html", "<p>plain</p>");
    /** The details of the bot's last tool result, as the app reads them to draw the page in the message. */
    const lastDetails = async (): Promise<Record<string, unknown>> => {
      const page = await world.harness.commit(
        (tx) => tx.scanEntries({ conversationId: world.root.id, order: "descending" }, 200),
        context,
      );
      const result = page.items.find((entry) => entry.kind === "pi.tool-result");
      const [message] = (result?.model ?? []) as readonly { details?: Record<string, unknown> }[];
      return message?.details ?? {};
    };
    const embedded = async (item: string) =>
      embeddedPage(await world.harness.snapshot(Library, context), item);

    await say(world.root, "Make a checklist I can tick off here.");
    const [first] = await world.library();
    id = first!.id;
    expect(first!.embed).toBe(true);
    expect(await lastDetails()).toMatchObject({ id, embed: true });
    expect(await embedded(id)).toMatchObject({ id, title: "Launch checklist" });

    // Published again without saying: it stays embedded.
    await say(world.root, "Update it.");
    expect((await world.library())[0]!.embed).toBe(true);
    expect(await lastDetails()).toMatchObject({ id, embed: true });

    // Published with embed off: a page of the Library only, with no bridge.
    await say(world.root, "Stop showing it in the chat.");
    expect((await world.library())[0]).not.toHaveProperty("embed");
    expect(await lastDetails()).not.toHaveProperty("embed");
    expect(await embedded(id)).toBeUndefined();

    // A page published without embed, as every page stored before it was, reads as it always did.
    id = "";
    await say(world.root, "Make a plain page.");
    const plain = (await world.library()).find((item) => item.title === "Plain")!;
    expect(plain).not.toHaveProperty("embed");
    expect(await lastDetails()).not.toHaveProperty("embed");
    expect(await embedded(plain.id)).toBeUndefined();
    expect(prompt).toContain(`- ${plain.id} (page, bot 1): Plain`);
    await world.harness.close(context);
  });
});

describe("a page's links", () => {
  const library = (share?: string): LibraryValue => ({
    key: "k".repeat(43),
    items: [
      {
        id: "p7",
        kind: "page",
        title: "Report",
        conversationId: 1,
        source: "/home/user/report",
        entry: "index.html",
        version: 7,
        files: 1,
        bytes: 10,
        at: 0,
        updatedAt: 0,
        ...(share === undefined ? {} : { share }),
      },
    ],
  });

  it("opens an item with a grant until it expires, and with nothing forged", async () => {
    const now = 1_800_000_000_000;
    const grant = await signGrant(library().key, "p7", now);
    expect((await resolveCapability(library(), grant, now + GRANT_TTL_MS - 1))?.id).toBe("p7");
    expect(await resolveCapability(library(), grant, now + GRANT_TTL_MS)).toBeUndefined();
    const [id, expiry, signature] = grant.split(".");
    const later = `${id}.${Number(expiry) + 1000}.${signature}`;
    expect(await resolveCapability(library(), later, now)).toBeUndefined();
    expect(await resolveCapability({ ...library(), key: "other" }, grant, now)).toBeUndefined();
  });

  it("opens a page grant only with its original signature encoding", async () => {
    const now = 1_800_000_000_000;
    const stored = library();
    const grant = await signGrant(stored.key, "p7", now);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // A SHA-256 MAC ends with two unused bits in its unpadded Base64URL encoding.
    const differentPaddingBits = grant.slice(0, -1) + alphabet[alphabet.indexOf(grant.at(-1)!) + 1];
    expect((await resolveCapability(stored, grant, now))?.id).toBe("p7");
    expect(await resolveCapability(stored, grant + "=", now)).toBeUndefined();
    expect(await resolveCapability(stored, differentPaddingBits, now)).toBeUndefined();
  });

  it("opens a shared item by its token only while it is shared", async () => {
    const token = "t".repeat(43);
    expect((await resolveCapability(library(token), token, 0))?.id).toBe("p7");
    expect(await resolveCapability(library(), token, 0)).toBeUndefined();
    expect(await resolveCapability(library(token), "t".repeat(42), 0)).toBeUndefined();
  });

  it("serves only paths inside the snapshot", () => {
    expect(snapshotPath("", "index.html")).toBe("index.html");
    expect(snapshotPath("data/days.json", "index.html")).toBe("data/days.json");
    expect(snapshotPath("docs/", "index.html")).toBe("docs/index.html");
    expect(snapshotPath("../other/index.html", "index.html")).toBeUndefined();
    expect(snapshotPath("a/%2e%2e/b", "index.html")).toBeUndefined();
    expect(snapshotPath("%E0%A4%A", "index.html")).toBeUndefined();
  });
});
