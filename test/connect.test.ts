import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Harness } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { dismissApprovals, review } from "../src/approvals.ts";
import { readApps } from "../src/apps.ts";
import { type ConnectCard, ConnectCards, CONNECT_CARDS_KIND } from "../src/connect-cards.ts";
import { connectOutward } from "../src/connect.ts";
import { mcpToolName } from "../src/mcp.ts";
import { appsOperation } from "../src/workspace-apps.ts";
import {
  context,
  type ProviderOptions,
  SERVER,
  startDocs,
  workspace,
  type World,
} from "./apps-world.ts";

/** Resolves with the cards once one waits. */
function cardWaits(harness: Harness): Promise<ConnectCard[]> {
  return new Promise((resolve) => {
    const observation = harness.observeCommits({
      advance: (publication) => {
        for (const change of publication.changes) {
          if (
            change.type !== "document" ||
            change.kind !== "change" ||
            change.record.kind !== CONNECT_CARDS_KIND
          )
            continue;
          const { cards } = change.value as unknown as { cards: ConnectCard[] };
          if (cards.length > 0) {
            observation.detach();
            resolve(structuredClone(cards));
            return;
          }
        }
      },
      end: () => {},
    });
  });
}

/** The person presses the card's **Connect** (or **Retry**): a sign-in for the card, which their browser follows. */
async function connectOnCard(world: World, card: ConnectCard) {
  const started = await appsOperation(world.host, {
    op: "sign-in",
    app: card.app,
    card: card.id,
    by: "ada",
  });
  if (!started.ok) throw new Error(started.error);
  const stored = (await world.harness.snapshot(ConnectCards, context))?.cards.find(
    (each) => each.id === card.id,
  );
  // **Reopen** opens the same sign-in while it waits.
  expect(stored?.signIn?.url).toBe(started.signIn?.url);
  return world.browse(started.signIn!.url);
}

const search = mcpToolName("docs", "search");

describe("connect_app", () => {
  it("adds a catalog app, waits on its Connect card while the person signs in, and the tools work in the same run", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("connect_app", { app: "docs", reason: "To search the docs for you" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(search, { query: "webhooks" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Found it.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit(
      { type: "input", content: "Search the docs" },
      context,
    );
    const [card] = await waiting;
    expect(card).toMatchObject({
      conversationId: world.root.id,
      reason: "To search the docs for you",
      label: "",
    });
    // The app was added, Needs auth, for the card to connect.
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps).toEqual([
      expect.objectContaining({ id: card!.app, status: "needs-auth" }),
    ]);

    const { text } = await connectOnCard(world, card!);
    expect(text).toContain("Connected to Docs as ana@example.com");
    expect((await submission.wait(context)).status).toBe("done");
    const results = await world.results();
    expect(results[0]).toEqual({
      text: "Docs is connected as ana@example.com; its tools are ready from your next step.",
      isError: false,
    });
    // The run that asked used the app's tool, signed with the new account's token.
    expect(results.at(-1)).toEqual({
      text: expect.stringMatching(/^searched as at_1_/u),
      isError: false,
    });
    expect((await world.harness.snapshot(ConnectCards, context))?.cards).toEqual([]);
  });

  it("keeps waiting after a refused sign-in, with the provider's words on the card, and Retry wakes it", async () => {
    const options: { -readonly [K in keyof ProviderOptions]: ProviderOptions[K] } = { deny: true };
    const world = await workspace(options);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("connect_app", { app: "docs", reason: "To search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Connected.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit({ type: "input", content: "Connect docs" }, context);
    const [card] = await waiting;
    const refused = await connectOnCard(world, card!);
    expect(refused.text).toContain("The person declined");
    const failed = (await world.harness.snapshot(ConnectCards, context))?.cards[0];
    expect(failed?.error).toContain("Docs said: The person declined");
    expect(failed?.signIn).toBeUndefined();

    options.deny = false;
    await connectOnCard(world, failed!);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]?.text).toContain("Docs is connected as ana@example.com");
  });

  it("closes the card when the person writes instead, and the run reads the message", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("connect_app", { app: "docs", reason: "To search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Understood.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit({ type: "input", content: "Connect docs" }, context);
    await waiting;
    await dismissApprovals(world.harness, world.root.id, "ada", context);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]).toEqual({
      text: "The person wrote a new message instead of connecting Docs. Read it.",
      isError: true,
    });
    expect((await world.harness.snapshot(ConnectCards, context))?.cards).toEqual([]);
  });

  it("answers at once for an app already connected, and signs in a second account by its new label", async () => {
    const world = await workspace();
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("connect_app", { app: "Docs", reason: "To search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Already there.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Connect docs" }, context)
    ).wait(context);
    expect((await world.results())[0]?.text).toBe(
      "Docs is already connected; its tools are ready.",
    );

    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("connect_app", {
            app: "docs",
            account: "personal",
            reason: "Your personal docs",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit(
      { type: "input", content: "Connect my personal docs" },
      context,
    );
    const [card] = await waiting;
    expect(card?.label).toBe("personal");
    await connectOnCard(world, card!);
    expect((await submission.wait(context)).status).toBe("done");
    const apps = await readApps(world.harness, context);
    expect(apps[0]?.accounts.map((account) => account.label)).toEqual(["", "personal"]);
  });
});

describe("add_app and add_mcp_server", () => {
  it("add_app finds the app the person names in the catalog, adds it and connects it", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("add_app", { query: "Add the Docs app", reason: "You asked for it" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Docs is ready.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit(
      { type: "input", content: "Add the Docs app" },
      context,
    );
    const [card] = await waiting;
    await connectOnCard(world, card!);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]?.text).toBe(
      "Docs is connected as ana@example.com; its tools are ready from your next step.",
    );
  });

  it("add_app names the catalog when nothing in it matches", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("add_app", { query: "Figma", reason: "Designs" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Not in the catalog.")]),
    ]);
    await (await world.root.submit({ type: "input", content: "Add Figma" }, context)).wait(context);
    expect((await world.results())[0]).toEqual({
      text: expect.stringContaining('No catalog app matches "Figma". The catalog has: Docs.'),
      isError: true,
    });
  });

  it("add_mcp_server adds a server by URL, and one that asks for a sign-in shows its Connect card", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("add_mcp_server", {
            name: "Team docs",
            url: SERVER,
            reason: "To search them",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Added.")]),
    ]);
    const waiting = cardWaits(world.harness);
    const submission = await world.root.submit(
      { type: "input", content: "Add our docs server" },
      context,
    );
    const [card] = await waiting;
    await connectOnCard(world, card!);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]?.text).toContain("Team docs is connected as ana@example.com");
    expect((await readApps(world.harness, context))[0]).toMatchObject({
      name: "team-docs",
      custom: { type: "remote", oauth: true },
    });
  });

  it("refuses a server on a private network", async () => {
    const world = await workspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("add_mcp_server", {
            name: "Inner",
            url: "https://10.0.0.5/mcp",
            reason: "x",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Refused.")]),
    ]);
    await (await world.root.submit({ type: "input", content: "Add it" }, context)).wait(context);
    expect((await world.results())[0]).toMatchObject({ isError: true });
    expect(await readApps(world.harness, context)).toEqual([]);
  });

  it("asks the person before adding a server or removing an app, showing what", () => {
    const ask = (name: string, args: Record<string, unknown>) =>
      review({ name, arguments: args }, { rules: [], next: 1 }, connectOutward)?.operation;
    expect(
      ask("add_mcp_server", { name: "Docs", url: "https://mcp.docs.example/mcp" }),
    ).toMatchObject({
      kind: "action",
      target: "https://mcp.docs.example/mcp",
      inputs: [
        { label: "Name", value: "Docs" },
        { label: "Server URL", value: "https://mcp.docs.example/mcp" },
      ],
    });
    expect(
      ask("add_mcp_server", { name: "Everything", command: "npx", arguments: ["-y", "pkg"] }),
    ).toMatchObject({ target: "npx -y pkg" });
    expect(ask("remove_app", { app: "Linear" })).toMatchObject({
      kind: "delete",
      target: "Linear",
    });
    // Adding a catalog app or connecting one asks nothing: it reaches nothing until the person signs in.
    expect(ask("add_app", { query: "Linear" })).toBeUndefined();
    expect(ask("connect_app", { app: "linear" })).toBeUndefined();
  });
});
