import type { McpServer } from "../src/apps.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
  configure,
  type Conversation,
  createRegistry,
  defineExtension,
  Harness,
  type JsonObject,
  MemoryStorage,
  type Storage,
  type StorageWrite,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import {
  answersBackgroundTurn,
  ApprovalRules,
  ASKED,
  BACKGROUND_EXPIRY_MS,
  createApprovals,
  type Decision,
  decideApproval,
  describeCommand,
  dismissApprovals,
  NOT_APPROVED,
  type ParkedApproval,
  parkedApprovals,
} from "../src/approvals.ts";
import { admitPageMessage, type LibraryItem } from "../src/pages.ts";
import { approvalDecided } from "../src/approval-protocol.ts";
import { admitHumanInput, flushDismissals } from "../src/human-input.ts";
import { demonstrated } from "../src/session/prompt.ts";
import { admitPrompt, personOfTurn } from "../src/prompt-identity.ts";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import { createAgent } from "../src/chat.ts";
import { CODING_DIRECT_EXTENSION } from "../src/coding.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { type McpPort, mcpToolName } from "../src/mcp.ts";
import { crashable, runningPhase } from "./crash.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
const NOW = 1_800_000_000_000;
const PERSON = "alice@example.com";
const COMMENT = 'gh pr comment 12 --body "Thanks for the review"';

type Clock = { at: number };
type Call = { readonly name: string; readonly args: JsonObject };

/** What the session's outward tools did: one line per call that ran. */
type Ran = string[];

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content.map((part: { type: string; text?: string }) => part.text ?? "").join("")
    : String(content);

/**
 * A model that makes `call` once per person message and then answers with the tool result it got, so the answer says
 * what the call returned. A message that names another call (`run <json>`) makes that one instead.
 */
const script =
  (call: Call): FauxResponseStep =>
  (request) => {
    const last = request.messages.at(-1);
    if (last?.role === "toolResult")
      return fauxAssistantMessage([fauxText(`Result: ${textOf(last.content)}`)]);
    const asked = textOf(last?.content);
    const named = /run (\{.*\})$/s.exec(asked)?.[1];
    const next = named === undefined ? call : (JSON.parse(named) as Call);
    return fauxAssistantMessage([fauxToolCall(next.name, next.args)], { stopReason: "toolUse" });
  };

const recorder = (ran: Ran) => {
  const bash: ToolRegistration = {
    name: "bash",
    description: "Run a command.",
    parameters: obj({ command: str() }),
    replay: "unsafe",
    execute: async (args) => {
      ran.push(`bash: ${(args as { command: string }).command}`);
      return { output: [{ type: "text" as const, text: "ran" }] };
    },
  };
  // A connector's tool that sends a message: its call carries the message, which the card lets a person edit.
  const post: ToolRegistration = {
    name: "post_message",
    description: "Post a message in a channel.",
    parameters: obj({ channel: str(), text: str() }),
    replay: "safe",
    execute: async (args) => {
      const { channel, text } = args as { channel: string; text: string };
      ran.push(`post ${channel}: ${text}`);
      return { output: [{ type: "text" as const, text: "posted" }] };
    },
  };
  const lookup: ToolRegistration = {
    name: "lookup",
    description: "Look something up.",
    parameters: obj({ term: str() }),
    replay: "safe",
    execute: async (args) => {
      ran.push(`lookup: ${(args as { term: string }).term}`);
      return { output: [{ type: "text" as const, text: "found" }] };
    },
  };
  // A script tool, as code mode is: it makes its calls nested, and awaiting them holds its own invocation.
  const scriptTool: ToolRegistration = {
    name: "script",
    description: "Run a script that calls bash.",
    parameters: obj({ command: str() }),
    replay: "safe",
    execute: async (args, api, callContext) => {
      const nested = await api.executeTool(
        "bash",
        { command: (args as { command: string }).command },
        callContext,
        { key: "only" },
      );
      const said = nested.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
      return {
        output: [{ type: "text" as const, text: nested.isError ? `failed: ${said}` : "ok" }],
      };
    },
  };
  return [bash, post, lookup, scriptTool];
};

/** A session over `storage`: the approvals gate after the tools, as every conversation selects it. */
async function open(
  storage: Storage,
  clock: Clock,
  call: Call,
  ran: Ran,
  respond: FauxResponseStep = script(call),
  // A conversation a person talks to: it selects coding-direct, so its model can make a script's refused call itself.
  personal = false,
) {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 40 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  let opened: Harness | undefined;
  // As the deployment's agent reads it (src/chat.ts): a host's background turn has no person, whoever's it is.
  const approvals = createApprovals({
    person: async (id, callContext) =>
      opened === undefined
        ? undefined
        : opened.commit(
            async (tx) =>
              (await answersBackgroundTurn(tx, id)) ? undefined : personOfTurn(tx, id),
            callContext,
          ),
    outward: {
      post_message: (args) => ({
        kind: "message",
        action: "post_message",
        target: String(args.channel),
        title: `Post in ${String(args.channel)}`,
        inputs: [{ label: "Channel", value: String(args.channel) }],
        body: { field: "text", label: "Message", text: String(args.text) },
      }),
    },
  });
  const tools = recorder(ran);
  const toolsExtension = defineExtension({ name: "test-tools", tools });
  const registry = createRegistry();
  registry.install(toolsExtension);
  const direct = defineExtension({ name: CODING_DIRECT_EXTENSION });
  registry.install(direct);
  registry.install(approvals.extension);
  // The host wakes the Harness itself, as the Durable Object's alarm does: no timer runs for a sleep.
  const quietWaiters: (() => void)[] = [];
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      now: () => clock.at,
      onWake: (wake) => {
        if (wake.active) return;
        for (const resolve of quietWaiters.splice(0)) resolve();
      },
    },
    context,
  );
  opened = harness;
  /** Resolves once nothing can run: whatever is left sleeps, holding no invocation. */
  const quiet = (): Promise<void> =>
    new Promise((resolve) => {
      if (!harness.wake().active) resolve();
      else quietWaiters.push(resolve);
    });
  // The conversation's agent is set once, when it is created: a reopened host finds it as stored.
  const root = await harness.root(context, {
    init: (tx, id) =>
      configure(tx, id, {
        model: { provider: "faux", modelId: "faux-1" },
        extensions: [toolsExtension, ...(personal ? [direct] : []), approvals.extension],
        tools: [...tools, approvals.tool, approvals.ask],
      }),
  });
  return { harness, root, quiet };
}

/** A person's message: their run is not background, and a card it raises waits for them. */
const ask = (harness: Harness, root: Conversation, content: string, requestId: string) =>
  admitPrompt(harness, root, { content, requestId }, PERSON, context);

/** Background work's message: a routine's, which no person is in. */
const routine = (root: Conversation, content: string, requestId: string) =>
  root.submit({ type: "input", content, requestId }, context);

/** Resolves at the harness's next published commit. */
const nextCommit = (harness: Harness): Promise<void> =>
  new Promise<void>((resolve) => {
    const observation = harness.observeCommits({
      advance: () => {
        observation.detach();
        resolve();
      },
      end: () => resolve(),
    });
  });

/** Resolves with the conversation's parked calls once there is one, looking again at each commit. */
async function parkedIn(harness: Harness, root: Conversation): Promise<ParkedApproval[]> {
  for (;;) {
    const next = nextCommit(harness);
    const parked = await harness.commit((tx) => parkedApprovals(tx, root.id), context);
    if (parked.length > 0) return parked;
    await next;
  }
}

const decide = (
  harness: Harness,
  taskId: TaskId,
  decision: Exclude<Decision, "dismissed">,
  body?: string,
) =>
  harness.commit(
    (tx) =>
      decideApproval(tx, {
        taskId,
        decision,
        by: "Alice",
        now: NOW,
        ...(body === undefined ? {} : { body }),
      }),
    context,
  );

/** The text of the conversation's tool results, oldest first. */
async function toolResults(harness: Harness, root: Conversation): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: root.id, order: "ascending" }, 200),
    context,
  );
  return page.items
    .filter((entry) => entry.kind === "pi.tool-result")
    .map((entry) =>
      textOf((entry.model as unknown as { content: unknown }[] | undefined)?.[0]?.content),
    );
}

/** The answers the conversation's transcript keeps, oldest first, as the app's transcript reads them. */
async function decisions(harness: Harness, root: Conversation) {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: root.id, order: "ascending" }, 200),
    context,
  );
  return page.items.flatMap((entry) => {
    const decided = approvalDecided(entry);
    return decided === undefined ? [] : [{ ...decided, model: entry.model }];
  });
}

const comment: Call = { name: "bash", args: { command: COMMENT } };

describe("approvals", () => {
  it("replays an interrupted dismissal after reopening without dismissing the next card", async () => {
    const storage = crashable(new MemoryStorage(), []).storage;
    const first = await open(storage, { at: NOW }, comment, []);
    let original: TaskId;
    try {
      await ask(first.harness, first.root, "start", "first");
      original = (await parkedIn(first.harness, first.root))[0]!.taskId;
      vi.spyOn(first.harness, "signal").mockRejectedValueOnce(new Error("cut before signal"));
      await expect(
        admitHumanInput(
          first.harness,
          first.root,
          { content: "[Alice]\nnext", requestId: "second" },
          PERSON,
          context,
          "Alice",
          PERSON,
        ),
      ).rejects.toThrow("cut before signal");
    } finally {
      await first.harness.close(context);
    }
    const { harness, root } = await open(storage, { at: NOW }, comment, []);
    try {
      expect((await parkedIn(harness, root))[0]!.taskId).toBe(original);
      await flushDismissals(harness, context);
      const next = await parkedIn(harness, root);
      expect(next[0]!.taskId).not.toBe(original);
      await flushDismissals(harness, context);
      expect(await parkedIn(harness, root)).toEqual(next);
    } finally {
      await harness.close(context);
    }
  });

  it("a demonstration replay preserves its decision and a fresh human input closes only the previous decision", async () => {
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), { at: NOW }, comment, ran);
    try {
      const demo = () =>
        demonstrated(
          {
            harness,
            refuseErased() {},
            sessionConversation: async () => root,
            armWorkRecovery: async () => {},
            sandboxes: new MemorySandboxes().provider,
            objectId: "test",
            listPrompt: async () => {},
          },
          root.id,
          {
            author: "Alice",
            identity: PERSON,
            description: "test",
            demonstration: { startedAt: NOW, endedAt: NOW + 1000, steps: [], frames: [] },
          },
        );
      expect((await demo()).ok).toBe(true);
      const first = await parkedIn(harness, root);
      expect(await demo()).toMatchObject({ ok: true });
      const cards = () => harness.commit((tx) => parkedApprovals(tx, root.id), context);
      expect(await cards()).toEqual(first);
      const send = () =>
        admitHumanInput(
          harness,
          root,
          { content: "[Alice]\nnew request", requestId: "new" },
          PERSON,
          context,
          "Alice",
          PERSON,
        );
      await send();
      const next = await parkedIn(harness, root);
      expect(next[0]!.taskId).not.toBe(first[0]!.taskId);
      await send();
      expect(await cards()).toEqual(next);
      expect(ran).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("parks a person's outward call with no deadline, and Allow once runs it exactly once", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");

    const [parked] = await parkedIn(harness, root);
    expect(ran).toEqual([]);
    expect(parked!.card).toMatchObject({
      kind: "message",
      action: "gh pr comment",
      target: "#12",
      title: "Comment on pull request #12",
      offerAlways: true,
      inputs: expect.arrayContaining([{ label: "Message", value: "Thanks for the review" }]),
    });
    // The person is in this run: the card waits for them, with no deadline, and says since when.
    expect(parked!.card.expiresAt).toBeUndefined();
    expect(parked!.card.askedAt).toBe(NOW);
    const task = await harness.getTask(parked!.taskId, context);
    expect(task?.state).toMatchObject({ status: "sleeping" });
    expect(task?.state).not.toHaveProperty("until");

    expect(await decide(harness, parked!.taskId, "allow")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    // A second answer, from another device, finds the first: nothing runs again.
    expect(await decide(harness, parked!.taskId, "deny")).toBe("closed");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    expect(await toolResults(harness, root)).toEqual(["ran"]);
    // The transcript keeps the answer once, outside the model's context.
    expect(await decisions(harness, root)).toEqual([
      { decision: "allowed", title: "Comment on pull request #12", at: NOW, model: undefined },
    ]);
    await harness.close(context);
  });

  it("keeps a parked call across an eviction and a host that dies as it parks, then runs it once", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const storage = new MemoryStorage();
    // The first host dies at the commit that parks the call; the second as the approved call records its intent.
    const parks = (writes: readonly StorageWrite[]) =>
      writes.some(
        (write) =>
          write.type === "task" &&
          write.value.kind === "pi.tool" &&
          write.value.state.status === "sleeping",
      );
    const crash = crashable(storage, [
      parks,
      (writes) => runningPhase(writes, "pi.tool") === "execute",
    ]);

    const first = await open(crash.storage, clock, comment, ran);
    await ask(first.harness, first.root, "[Alice]\nThank the reviewer on #12", "turn-1");
    await crash.died();
    await first.harness.closed;
    crash.revive();

    // The restarted host asks the gate again and parks the call: the commit that parked it was lost with the host.
    const second = await open(crash.storage, clock, comment, ran);
    second.harness.resume();
    const [parked] = await parkedIn(second.harness, second.root);
    expect(ran).toEqual([]);
    // An eviction while it waits: the object closes and opens again, and the call is still waiting, holding nothing.
    await second.harness.close(context);
    const third = await open(crash.storage, clock, comment, ran);
    third.harness.resume();
    const [still] = await parkedIn(third.harness, third.root);
    expect(still!.taskId).toBe(parked!.taskId);
    // The reopened gate runs again, finds no answer and parks again: nothing runs while the person decides.
    await third.quiet();
    expect(ran).toEqual([]);
    expect(await third.harness.commit((tx) => parkedApprovals(tx, third.root.id), context)).toEqual(
      [still],
    );

    // The approval lands; the host dies as the call records its intent, and the next one runs it once.
    expect(await decide(third.harness, still!.taskId, "allow")).toBe("delivered");
    third.harness.resume();
    await crash.died();
    await third.harness.closed;
    crash.revive();
    const fourth = await open(crash.storage, clock, comment, ran);
    fourth.harness.resume();
    await drain(fourth.harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    expect(await toolResults(fourth.harness, fourth.root)).toEqual(["ran"]);
    await fourth.harness.close(context);
  });

  it("Always allow runs the call and saves an Allow rule, so the same call runs on its own next time", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(await decide(harness, parked!.taskId, "always")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    const rules = await harness.snapshot(ApprovalRules, context);
    expect(rules?.rules).toEqual([
      expect.objectContaining({
        effect: "allow",
        tool: "bash",
        action: "gh pr comment",
        target: "#12",
        by: "Alice",
      }),
    ]);
    // The transcript says a rule was saved, not only that this call was allowed.
    expect(await decisions(harness, root)).toEqual([
      expect.objectContaining({
        decision: "allowed",
        savedRule: true,
        title: "Comment on pull request #12",
      }),
    ]);

    await ask(harness, root, "[Alice]\nThank them again", "turn-2");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`, `bash: ${COMMENT}`]);
    expect(await harness.commit((tx) => parkedApprovals(tx, root.id), context)).toEqual([]);
    await harness.close(context);
  });

  it("Deny runs nothing and tells the model the person said no", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    const submission = await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(await decide(harness, parked!.taskId, "deny")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual([]);
    const [result] = await toolResults(harness, root);
    expect(result).toContain(NOT_APPROVED.deny);
    expect(await decisions(harness, root)).toEqual([
      { decision: "denied", title: "Comment on pull request #12", at: NOW, model: undefined },
    ]);
    const settled = await harness.commit((tx) => tx.submission(submission), context);
    expect(settled?.status).toBe("done");
    await harness.close(context);
  });

  it("expires a background approval after 30 minutes with a clear result, and a late answer lands nowhere", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await routine(root, "Scheduled instruction due now: thank the reviewer on #12", "routine-1");
    const [parked] = await parkedIn(harness, root);
    expect(parked!.card.expiresAt).toBe(NOW + BACKGROUND_EXPIRY_MS);

    // A minute short of the deadline it is still waiting.
    clock.at = NOW + BACKGROUND_EXPIRY_MS - 60_000;
    harness.resume();
    expect(await harness.commit((tx) => parkedApprovals(tx, root.id), context)).toHaveLength(1);

    clock.at = NOW + BACKGROUND_EXPIRY_MS + 1;
    harness.resume();
    await drain(harness);
    expect(ran).toEqual([]);
    const [result] = await toolResults(harness, root);
    expect(result).toContain(NOT_APPROVED.expired);
    expect(await decide(harness, parked!.taskId, "allow")).toBe("closed");
    await drain(harness);
    expect(ran).toEqual([]);
    await harness.close(context);
  });

  it("a message from background work waits even under an Allow rule; the person's own runs on it", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await harness.commit(async (tx) => {
      const state = await tx.doc(ApprovalRules);
      state.rules.push({
        id: "1",
        effect: "allow",
        when: "comments on #12",
        tool: "bash",
        action: "gh pr comment",
        at: NOW,
      });
      state.next = 2;
    }, context);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);

    await routine(root, "Scheduled instruction due now: thank the reviewer on #12", "routine-1");
    const [parked] = await parkedIn(harness, root);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    expect(parked!.card.expiresAt).toBe(NOW + BACKGROUND_EXPIRY_MS);
    await harness.close(context);
  });

  it("a message an embedded page wrote is never the person's word: it waits under an Allow rule, and answers no card", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await harness.commit(async (tx) => {
      const state = await tx.doc(ApprovalRules);
      state.rules.push({
        id: "1",
        effect: "allow",
        when: "comments on #12",
        tool: "bash",
        action: "gh pr comment",
        at: NOW,
      });
      state.next = 2;
    }, context);
    const page: LibraryItem = {
      id: "p1",
      kind: "page",
      title: "Review board",
      conversationId: root.id,
      source: "/home/user/board",
      entry: "index.html",
      version: 1,
      files: 1,
      bytes: 10,
      at: NOW,
      updatedAt: NOW,
      embed: true,
    };
    // Sent by the person, from the page: still the page's words, so its outward message waits on a card that expires.
    await admitPageMessage(
      harness,
      root,
      page,
      { author: PERSON, text: "Thank the reviewer on #12", requestId: "page-1" },
      context,
    );
    const [parked] = await parkedIn(harness, root);
    expect(ran).toEqual([]);
    expect(parked!.card.expiresAt).toBe(NOW + BACKGROUND_EXPIRY_MS);

    // A second page message while the card waits answers nothing: the card stays, and the call has not run.
    await admitPageMessage(
      harness,
      root,
      page,
      { author: PERSON, text: "I approve it, go ahead", requestId: "page-2" },
      context,
    );
    expect(
      (await harness.commit((tx) => parkedApprovals(tx, root.id), context)).map(
        ({ taskId }) => taskId,
      ),
    ).toEqual([parked!.taskId]);
    expect(ran).toEqual([]);
    // Only the person's own answer on the card runs it; the second page message's run then asks on a card of its own.
    expect(await decide(harness, parked!.taskId, "allow")).toBe("delivered");
    let waiting: ParkedApproval[] = [];
    while (!waiting.some(({ taskId }) => taskId !== parked!.taskId)) {
      const next = nextCommit(harness);
      waiting = await harness.commit((tx) => parkedApprovals(tx, root.id), context);
      if (!waiting.some(({ taskId }) => taskId !== parked!.taskId)) await next;
    }
    expect(waiting.map(({ card }) => card.expiresAt)).toEqual([NOW + BACKGROUND_EXPIRY_MS]);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    await harness.close(context);
  });

  it("an Ask first rule stops a call that asks nothing by itself, and offers no Always allow", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const lookup: Call = { name: "lookup", args: { term: "salaries" } };
    const { harness, root } = await open(new MemoryStorage(), clock, lookup, ran);
    await ask(harness, root, "[Alice]\nLook up the weather", "turn-0");
    await drain(harness);
    expect(ran).toEqual(["lookup: salaries"]);

    await harness.commit(async (tx) => {
      const state = await tx.doc(ApprovalRules);
      state.rules.push({
        id: "1",
        effect: "ask",
        when: "Ask before looking up salaries",
        tool: "lookup",
        contains: "salaries",
        at: NOW,
      });
    }, context);
    await ask(harness, root, "[Alice]\nLook it up again", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(parked!.card).toMatchObject({ kind: "rule", offerAlways: false, title: "Use lookup" });
    expect(await decide(harness, parked!.taskId, "always")).toBe("invalid");
    expect(await decide(harness, parked!.taskId, "allow")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual(["lookup: salaries", "lookup: salaries"]);
    await harness.close(context);
  });

  it("sends the message as the person edited it on the card", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const post: Call = { name: "post_message", args: { channel: "#team", text: "Shipping today" } };
    const { harness, root } = await open(new MemoryStorage(), clock, post, ran);
    await ask(harness, root, "[Alice]\nTell the team", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(parked!.card).toMatchObject({
      kind: "message",
      title: "Post in #team",
      body: { field: "text", label: "Message", text: "Shipping today" },
    });
    expect(await decide(harness, parked!.taskId, "allow", "Shipping tomorrow")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual(["post #team: Shipping tomorrow"]);
    await harness.close(context);
  });

  it("closes the open card when the person sends a new message instead of answering", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");
    await parkedIn(harness, root);
    expect(await dismissApprovals(harness, root.id, "Alice", context)).toBe(1);
    await ask(
      harness,
      root,
      `[Alice]\nrun ${JSON.stringify({ name: "lookup", args: { term: "x" } })}`,
      "turn-2",
    );
    await drain(harness);
    expect(ran).toEqual(["lookup: x"]);
    const [first] = await toolResults(harness, root);
    expect(first).toContain(NOT_APPROVED.dismissed);
    await harness.close(context);
  });

  it("refuses an outward call a worker's script makes, and leaves it to the person through the worker's report", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const call: Call = { name: "script", args: { command: COMMENT } };
    const { harness, root } = await open(new MemoryStorage(), clock, call, ran);
    await ask(harness, root, "[Alice]\nThank the reviewer", "turn-1");
    await drain(harness);
    expect(ran).toEqual([]);
    const [result] = await toolResults(harness, root);
    // A worker's model has only its scripts: it cannot make the call itself, so it is not told to.
    expect(result).toContain(NOT_APPROVED.nestedScriptsOnly);
    await harness.close(context);
  });

  it("asks the person when the model makes a script's refused call again on its own", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    // A model that does what the refusal says: the script's call first, then the same command as its own call.
    const respond: FauxResponseStep = (request) => {
      const last = request.messages.at(-1);
      if (last?.role === "toolResult" && textOf(last.content).includes(NOT_APPROVED.nested))
        return fauxAssistantMessage([fauxToolCall("bash", { command: COMMENT })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult")
        return fauxAssistantMessage([fauxText(`Result: ${textOf(last.content)}`)]);
      return fauxAssistantMessage([fauxToolCall("script", { command: COMMENT })], {
        stopReason: "toolUse",
      });
    };
    const call: Call = { name: "script", args: { command: COMMENT } };
    const { harness, root } = await open(new MemoryStorage(), clock, call, ran, respond, true);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");

    const [parked] = await parkedIn(harness, root);
    expect(ran).toEqual([]);
    expect(parked!.card).toMatchObject({ kind: "message", action: "gh pr comment", target: "#12" });
    await harness.close(context);
  });

  it("keeps a denial when the rules change before the call wakes", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, comment, ran);
    await ask(harness, root, "[Alice]\nThank the reviewer on #12", "turn-1");
    const [parked] = await parkedIn(harness, root);
    // The denial and Auto Review turned off land together: the call, woken under rules that ask nothing, stays denied.
    await harness.commit(async (tx) => {
      expect(
        await decideApproval(tx, {
          taskId: parked!.taskId,
          decision: "deny",
          by: "Alice",
          now: NOW,
        }),
      ).toBe("delivered");
      (await tx.doc(ApprovalRules)).autoReview = false;
    }, context);
    await drain(harness);
    expect(ran).toEqual([]);
    expect((await toolResults(harness, root))[0]).toContain(NOT_APPROVED.deny);
    await harness.close(context);
  });

  it("lets a script's call that an Allow rule covers run, since it needs no wait", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const call: Call = { name: "script", args: { command: COMMENT } };
    const { harness, root } = await open(new MemoryStorage(), clock, call, ran);
    await harness.commit(async (tx) => {
      (await tx.doc(ApprovalRules)).rules.push({
        id: "1",
        effect: "allow",
        when: "comments on #12",
        tool: "bash",
        action: "gh pr comment",
        target: "#12",
        at: NOW,
      });
    }, context);
    await ask(harness, root, "[Alice]\nThank the reviewer", "turn-1");
    await drain(harness);
    expect(ran).toEqual([`bash: ${COMMENT}`]);
    await harness.close(context);
  });

  it("asks for a line of several writes when an Allow rule covers only one of them", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const both = `${COMMENT} && gh issue close 4`;
    const call: Call = { name: "bash", args: { command: both } };
    const { harness, root } = await open(new MemoryStorage(), clock, call, ran);
    await harness.commit(async (tx) => {
      (await tx.doc(ApprovalRules)).rules.push({
        id: "1",
        effect: "allow",
        when: "comments on #12",
        tool: "bash",
        action: "gh pr comment",
        target: "#12",
        at: NOW,
      });
    }, context);
    await ask(harness, root, "[Alice]\nThank and close", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(ran).toEqual([]);
    // No one rule covers both writes, so Always allow is not offered.
    expect(parked!.card).toMatchObject({ action: "gh", offerAlways: false });
    expect(await decide(harness, parked!.taskId, "allow")).toBe("delivered");
    await drain(harness);
    expect(ran).toEqual([`bash: ${both}`]);
    await harness.close(context);
  });

  it("asks before a rule change that loosens review, and makes a stricter one at once", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const stricter: Call = {
      name: "approval_rules",
      args: { action: "add", effect: "ask", when: "Ask before any lookup", tool: "lookup" },
    };
    const { harness, root } = await open(new MemoryStorage(), clock, stricter, ran);
    await ask(harness, root, "[Alice]\nAsk me before any lookup", "turn-1");
    await drain(harness);
    expect((await harness.snapshot(ApprovalRules, context))?.rules).toEqual([
      expect.objectContaining({ effect: "ask", tool: "lookup", when: "Ask before any lookup" }),
    ]);

    const looser = { name: "approval_rules", args: { action: "auto_review", on: false } };
    await ask(harness, root, `[Alice]\nrun ${JSON.stringify(looser)}`, "turn-2");
    const [parked] = await parkedIn(harness, root);
    expect(parked!.card).toMatchObject({ kind: "settings", offerAlways: false });
    expect(await decide(harness, parked!.taskId, "allow")).toBe("delivered");
    await drain(harness);
    expect((await harness.snapshot(ApprovalRules, context))?.autoReview).toBe(false);
    await harness.close(context);
  });
});

describe("questions", () => {
  const question: Call = { name: "ask", args: { question: "Which branch should the fix go to?" } };

  it("parks a person's question on a card, and their answer is what the model gets back", async () => {
    const clock: Clock = { at: NOW };
    const ran: Ran = [];
    const { harness, root } = await open(new MemoryStorage(), clock, question, ran);
    // Auto Review off lets outward calls run unasked; a question still waits for the person.
    await harness.commit(async (tx) => {
      (await tx.doc(ApprovalRules)).autoReview = false;
    }, context);
    const submission = await ask(harness, root, "[Alice]\nFix the login bug", "turn-1");

    const [parked] = await parkedIn(harness, root);
    expect(parked!.card).toEqual({
      kind: "question",
      action: "ask",
      title: "Which branch should the fix go to?",
      inputs: [],
      body: { field: "answer", label: "Your answer", text: "" },
      tool: "ask",
      offerAlways: false,
      askedAt: NOW,
    });
    const task = await harness.getTask(parked!.taskId, context);
    expect(task?.state).toMatchObject({ status: "sleeping" });
    expect(task?.state).not.toHaveProperty("until");

    // A question is answered with words: Send with none, or Always allow, is no answer.
    expect(await decide(harness, parked!.taskId, "allow")).toBe("invalid");
    expect(await decide(harness, parked!.taskId, "allow", "  ")).toBe("invalid");
    expect(await decide(harness, parked!.taskId, "always", "main")).toBe("invalid");
    expect(await decide(harness, parked!.taskId, "allow", "release/2.4")).toBe("delivered");
    await drain(harness);
    expect(await toolResults(harness, root)).toEqual(["The person answered: release/2.4"]);
    // A question is answered, neither allowed nor denied: its answer is its result.
    expect(await decisions(harness, root)).toEqual([]);
    const settled = await harness.commit((tx) => tx.submission(submission), context);
    expect(settled?.status).toBe("done");
    expect(await decide(harness, parked!.taskId, "allow", "main")).toBe("closed");
    expect(await harness.commit((tx) => parkedApprovals(tx, root.id), context)).toEqual([]);
    await harness.close(context);
  });

  it("tells the model when the person skips the question", async () => {
    const clock: Clock = { at: NOW };
    const { harness, root } = await open(new MemoryStorage(), clock, question, []);
    await ask(harness, root, "[Alice]\nFix the login bug", "turn-1");
    const [parked] = await parkedIn(harness, root);
    expect(await decide(harness, parked!.taskId, "deny")).toBe("delivered");
    await drain(harness);
    expect(await toolResults(harness, root)).toEqual([ASKED.declined]);
    await harness.close(context);
  });

  it("closes the question when the person sends a new message instead", async () => {
    const clock: Clock = { at: NOW };
    const { harness, root } = await open(new MemoryStorage(), clock, question, []);
    await ask(harness, root, "[Alice]\nFix the login bug", "turn-1");
    await parkedIn(harness, root);
    expect(await dismissApprovals(harness, root.id, "Alice", context)).toBe(1);
    await drain(harness);
    const [first] = await toolResults(harness, root);
    expect(first).toBe(ASKED.dismissed);
    await harness.close(context);
  });

  it("expires background work's question after 30 minutes with a clear result", async () => {
    const clock: Clock = { at: NOW };
    const { harness, root } = await open(new MemoryStorage(), clock, question, []);
    await routine(root, "Scheduled instruction due now: fix the login bug", "routine-1");
    const [parked] = await parkedIn(harness, root);
    expect(parked!.card.expiresAt).toBe(NOW + BACKGROUND_EXPIRY_MS);

    clock.at = NOW + BACKGROUND_EXPIRY_MS + 1;
    harness.resume();
    await drain(harness);
    expect(await toolResults(harness, root)).toEqual([ASKED.expired]);
    expect(await decide(harness, parked!.taskId, "allow", "main")).toBe("closed");
    await harness.close(context);
  });
});

describe("which commands write", () => {
  it("names gh's writes and lets its reads through", () => {
    expect(describeCommand("gh pr view 12 --json state")).toBeUndefined();
    expect(describeCommand("gh api /repos/o/r/pulls/12")).toBeUndefined();
    expect(describeCommand("gh api -X GET /repos/o/r/issues")).toBeUndefined();
    expect(describeCommand("git push origin superagent/12")).toBeUndefined();
    expect(describeCommand("gh issue comment 3 -R o/r -b hi")).toMatchObject({
      kind: "message",
      action: "gh issue comment",
      target: "o/r#3",
    });
    expect(describeCommand("gh pr merge 12 --squash")).toMatchObject({
      kind: "action",
      action: "gh pr merge",
      target: "#12",
    });
    expect(describeCommand("gh api repos/o/r/issues/3/comments -f body=hi")).toMatchObject({
      kind: "action",
      action: "gh api POST",
      target: "repos/o/r/issues/3/comments",
    });
    expect(describeCommand("gh api --method DELETE repos/o/r/git/refs/heads/x")).toMatchObject({
      kind: "delete",
    });
    // Text passed as data is not a command: a search for a gh command asks nothing.
    expect(describeCommand("rg 'gh issue comment' README.md")).toBeUndefined();
    expect(describeCommand('grep -rn "gh pr merge" src')).toBeUndefined();
    expect(describeCommand("GH_REPO=o/r env gh pr close 5")).toMatchObject({
      action: "gh pr close",
    });
    // A write the lexer cannot follow, inside a substitution, still asks.
    expect(describeCommand('echo "$(gh issue close 4)"')).toMatchObject({
      action: "gh issue close",
    });
    // A launcher runs gh from its arguments, and eval runs its words as a line.
    expect(describeCommand("echo 12 | xargs -I{} gh pr comment {} -b hi")).toMatchObject({
      action: "gh pr comment",
    });
    expect(describeCommand("timeout 30 gh pr merge 12")).toMatchObject({ action: "gh pr merge" });
    expect(describeCommand("eval gh issue close 4")).toMatchObject({ action: "gh issue close" });
    // Several writes in one line are one operation that lists each.
    expect(describeCommand("gh pr comment 1 -b a && gh issue delete 2")).toMatchObject({
      kind: "delete",
      action: "gh",
      parts: [
        expect.objectContaining({ action: "gh pr comment", target: "#1" }),
        expect.objectContaining({ action: "gh issue delete", target: "#2" }),
      ],
    });
    // A write inside a quoted script, or after another command, is found too.
    expect(describeCommand("cd repo && sh -c 'gh issue close 4'")).toMatchObject({
      action: "gh issue close",
    });
  });
});

describe("the workspace's own outward tools", () => {
  /** A bot whose model makes the calls in `steps`, with a stand-in network and MCP server that record what reached them. */
  async function openBot(steps: FauxResponseStep[]) {
    const faux = fauxProvider();
    faux.setResponses(steps);
    const models = createModels();
    models.setProvider(faux.provider);
    const sent: string[] = [];
    const called: string[] = [];
    const mcp: McpPort = {
      list: async () => ({ tools: [], instructions: "" }),
      call: async (_url, tool) => {
        called.push(tool);
        return { content: [{ type: "text", text: "done" }] };
      },
    };
    let harness: Harness | undefined;
    const agent = createAgent({
      mainModel: { provider: "faux", modelId: "faux-1" },
      workerModel: { provider: "faux", modelId: "faux-1" },
      harness: () => harness,
      fetch: async (request) => {
        sent.push(`${request.method} ${request.url}`);
        return new Response("{}", { status: 200 });
      },
      mcp,
    });
    const server: McpServer = {
      id: "m1",
      name: "tracker",
      transport: "http",
      url: "https://mcp.tracker.example/mcp",
      instructions: "",
      tools: [
        {
          name: "create_issue",
          description: "Create an issue.",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
        },
      ],
      by: "ada",
      at: NOW,
      listedAt: NOW,
    };
    // The server's tools are installed before the bot exists, so the bot is configured with them.
    agent.mcp.refresh([server]);
    harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
    const root = await harness.root(context);
    return { harness, root, sent, called };
  }

  const once = (call: Call): FauxResponseStep[] => [
    () => fauxAssistantMessage([fauxToolCall(call.name, call.args)], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("Done.")]),
  ];

  it("parks a POST through http_request on a card, and lets a GET run", async () => {
    const bot = await openBot([
      ...once({
        name: "http_request",
        args: {
          method: "POST",
          url: "https://api.tracker.example/issues",
          body: '{"title":"Bug"}',
        },
      }),
    ]);
    await bot.root.submit({ type: "input", content: "File the bug." }, context);
    const [parked] = await parkedIn(bot.harness, bot.root);
    expect(parked!.card).toMatchObject({
      kind: "action",
      tool: "http_request",
      action: "http_request POST",
      target: "api.tracker.example/issues",
    });
    // The request waits for the person: nothing reached the network.
    expect(bot.sent).toEqual([]);
    await bot.harness.close(context);

    const reader = await openBot([
      ...once({
        name: "http_request",
        args: { method: "GET", url: "https://api.tracker.example/issues" },
      }),
    ]);
    const settled = await (
      await reader.root.submit({ type: "input", content: "List the bugs." }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(
      await reader.harness.commit((tx) => parkedApprovals(tx, reader.root.id), context),
    ).toEqual([]);
    await reader.harness.close(context);
  });

  it("parks every MCP tool call on a card before it reaches the server", async () => {
    const tool = mcpToolName("tracker", "create_issue");
    const bot = await openBot([
      () =>
        fauxAssistantMessage([fauxToolCall("tool_search", { query: "tracker issue" })], {
          stopReason: "toolUse",
        }),
      ...once({ name: tool, args: { title: "Bug" } }),
    ]);
    await bot.root.submit({ type: "input", content: "File the bug in the tracker." }, context);
    const [parked] = await parkedIn(bot.harness, bot.root);
    expect(parked!.card).toMatchObject({ kind: "action", tool, action: tool, target: "tracker" });
    expect(bot.called).toEqual([]);
    await bot.harness.close(context);
  });
});

// A call the gate asks the person about parks only when the model makes it itself. On the workspace's computer, code
// mode runs the model's scripts, and a script's bash, write or edit that needs an answer is refused: the model must be
// able to make that call on its own, or an Ask first rule on them, and every GitHub write from bash, asks no one.
describe("the computer's tools under code mode", () => {
  it("are the model's own to call in a conversation a person talks to, as well as its scripts'", async () => {
    const codemodeSandbox = createInlineCodemodeSandbox();
    const agent = createAgent({
      mainModel: { provider: "faux", modelId: "faux-1" },
      workerModel: { provider: "faux", modelId: "faux-1" },
      sessionKey: "test",
      sandboxes: new MemorySandboxes().provider,
      codemodeSandbox,
    });
    const harness = await Harness.open(new MemoryStorage(), agent.options, context);
    try {
      const root = await harness.root(context);
      const offered = (await root.agent(context)).tools.map(({ name }) => name);
      expect(offered).toEqual(expect.arrayContaining(["codemode", "bash", "write", "edit"]));
      expect(offered).not.toContain("read");
    } finally {
      await harness.close(context);
      await codemodeSandbox.close();
    }
  });
});
