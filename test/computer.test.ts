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
import { AgentDoc, type Conversation, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { inheritComputer } from "../src/computer.ts";
import { computerId } from "../src/workspaces.ts";
import { forkFromApp } from "../src/fork.ts";
import { SandboxAssignment } from "../src/subagents.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** A workspace with in-memory sandboxes, whose model answers as `script` says, step by step. */
async function openWorkspace(
  script: FauxResponseStep[],
  connector: { readonly repo?: string; readonly github?: { api: () => Promise<never> } } = {},
) {
  const faux = fauxProvider();
  faux.setResponses(script);
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
    ...connector,
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const chat = () => harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  return { harness, sandboxes, chat, root: await harness.root(context) };
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

/** The text of the newest tool result a request carries. */
const lastToolResult = (messages: readonly Message[]): string =>
  textOf(messages.findLast((message) => message.role === "toolResult")!);

describe("the workspace's computer", () => {
  it("is one machine: a file one conversation writes, another conversation reads", async () => {
    let read = "";
    const world = await openWorkspace([
      fauxAssistantMessage(
        [fauxToolCall("write", { path: "notes/plan.md", content: "Ship the bots.\n" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Saved the plan.")]),
      fauxAssistantMessage([fauxToolCall("read", { path: "notes/plan.md" })], {
        stopReason: "toolUse",
      }),
      (request) => {
        read = lastToolResult(request.messages);
        return fauxAssistantMessage([fauxText("The plan says to ship the bots.")]);
      },
    ]);
    await say(world.root, "Write the plan down.");
    const chat = await world.chat();
    await say(chat, "What does the plan say?");

    expect(read).toContain("Ship the bots.");
    for (const conversation of [world.root, chat]) {
      expect(await world.harness.snapshot(SandboxAssignment, conversation.id, context)).toEqual({
        id: computerId("test"),
        kind: "nimbus",
        shared: true,
      });
    }
    expect([...world.sandboxes.files.keys()]).toEqual([computerId("test")]);
    await world.harness.close(context);
  });

  it("is the main conversation's in a workspace that serves a repository too", async () => {
    const world = await openWorkspace([fauxAssistantMessage([fauxText("Hello.")])], {
      repo: "acme/widgets",
      github: {
        api: () => Promise.reject(new Error("GitHub is not called here")),
      },
    });
    await say(world.root, "Hello.");
    expect(await world.harness.snapshot(SandboxAssignment, world.root.id, context)).toEqual({
      id: computerId("test"),
      kind: "nimbus",
      shared: true,
    });
    await world.harness.close(context);
  });

  it("outlives the subagent that worked beside it", async () => {
    // One model for every conversation, answering by the newest message as the subagent tests do.
    const step: FauxResponseStep = (request) => {
      const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
      const text = textOf(last);
      if (last.role === "user" && text.includes("Have a subagent count")) {
        return fauxAssistantMessage(
          [fauxToolCall("subagent_spawn", { label: "counter", task: "Count to three." })],
          { stopReason: "toolUse" },
        );
      }
      if (last.role === "user" && text.includes("Count to three.")) {
        return fauxAssistantMessage([fauxText("1, 2, 3.")]);
      }
      return fauxAssistantMessage([fauxText("Noted.")]);
    };
    const world = await openWorkspace(Array.from({ length: 20 }, () => step));
    await say(world.root, "Have a subagent count to three.");
    // The subagent runs in the background: let the session run every task until none can make progress.
    await drain(world.harness);

    expect(world.sandboxes.destroyed).toHaveLength(1);
    expect(world.sandboxes.destroyed[0]).not.toBe(computerId("test"));
    expect(await world.harness.snapshot(SandboxAssignment, world.root.id, context)).toMatchObject({
      id: computerId("test"),
    });
    await world.harness.close(context);
  });

  it("goes with a chat into its fork, and stays out of a task's own sandbox", async () => {
    const world = await openWorkspace([
      fauxAssistantMessage([fauxText("Hello.")]),
      fauxAssistantMessage([fauxText("Hello.")]),
    ]);
    const chat = await world.chat();
    const own = await world.harness.createConversation(
      { ownership: { kind: "ownerless" } },
      context,
    );
    await say(chat, "Hi.");
    await say(own, "Hi.");
    /** The newest entry of a conversation: where a person forks from. */
    const newest = async (conversation: Conversation) =>
      (
        await world.harness.commit(
          (tx) => tx.scanEntries({ conversationId: conversation.id }, 1),
          context,
        )
      ).items[0]!.id;
    const at = { [chat.id]: await newest(chat), [own.id]: await newest(own) };
    await world.harness.commit(async (tx) => {
      const assignment = await tx.doc(SandboxAssignment, own.id);
      assignment.id = "test-own";
      assignment.kind = "linux";
      delete assignment.shared;
    }, context);
    const [fromChat, fromOwn] = await world.harness.commit(async (tx) => {
      const forks = [];
      for (const parent of [chat.id, own.id]) {
        const fork = await tx.forkConversation(parent, at[parent]!, {
          ownership: { kind: "ownerless" },
        });
        await inheritComputer(tx, parent, fork.id);
        forks.push(fork.id);
      }
      return forks;
    }, context);

    expect(await world.harness.snapshot(SandboxAssignment, fromChat!, context)).toMatchObject({
      id: computerId("test"),
      shared: true,
    });
    expect(
      (await world.harness.snapshot(SandboxAssignment, fromOwn!, context))?.id,
    ).toBeUndefined();
    await world.harness.close(context);
  });

  // A fork's history ends at the message it forks from, but it runs what its parent runs now: a tool or extension the
  // parent gained since that message (a deploy's, say) is the fork's too.
  it("runs a fork of an old message with its parent's agent as it is now", async () => {
    const world = await openWorkspace(
      Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("Hello.")])),
    );
    const chat = await world.chat();
    await say(chat, "Hi.");
    const [first] = (
      await world.harness.commit((tx) => tx.scanEntries({ conversationId: chat.id }, 1), context)
    ).items;
    // After that message, the parent's agent changes.
    await world.harness.commit(async (tx) => {
      (await tx.doc(AgentDoc, chat.id)).thinkingLevel = "low";
    }, context);
    const { conversationId } = await forkFromApp(
      world.harness,
      { conversationId: chat.id, entryId: first!.id, direction: "Try it shorter.", by: "ada" },
      context,
    );
    const parent = await world.harness.snapshot(AgentDoc, chat.id, context);
    const fork = await world.harness.snapshot(AgentDoc, conversationId, context);
    expect(fork?.thinkingLevel).toBe("low");
    expect(fork?.extensions).toEqual(parent?.extensions);
    expect(fork?.tools).toEqual(parent?.tools);
    await world.harness.close(context);
  });
});
