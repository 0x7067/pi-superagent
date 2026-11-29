import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type ConversationId,
  type Cursor,
  defineDoc,
  defineDocFamily,
  type EntryId,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { inheritComputer } from "./computer.ts";
import { BotExtensions, extensionToolsOf } from "./extensions.ts";
import { Anchor, BACKGROUND } from "./subagents.ts";

/** The first fork that still reads this chat's history, optionally before another known dependency. */
export async function firstForkFrom(
  tx: Tx,
  parent: ConversationId,
  before?: ConversationId,
): Promise<ConversationId | undefined> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({ order: "ascending" }, 100, cursor);
    for (const record of page.items) {
      if (before !== undefined && record.id >= before) return undefined;
      if (record.parent?.conversationId === parent) return record.id;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

/**
 * Where a conversation a fork made came from, keyed by the request that made it: a repeat of that request finds the
 * conversation instead of forking a second one.
 */
const ConversationForks = defineDocFamily<
  {
    conversationId?: ConversationId;
    parent?: ConversationId;
    entry?: EntryId;
  },
  null
>({
  kind: "app.conversation-fork",
  family: true,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** A conversation a fork made: where it came from, and what its first request names it. */
export type MadeFork = { readonly parent: number; readonly entry: number; readonly title: string };

/**
 * The conversations a fork made, by id. Kept for the app, which lists them beside the main chat, and names each one so
 * a person who left it can find it again; a conversation no fork made carries no entry.
 */
export const MadeForks = defineDoc<{ readonly forks: Record<string, MadeFork> }>({
  kind: "app.made-forks",
  version: 1,
  scope: "session",
  initial: () => ({ forks: {} }),
  checkpointWhen: () => false,
});

/**
 * How a fork's first request names it: the first line of what the person asked for, as dated labels in the app read
 * it, cut to a line.
 */
export const forkTitle = (direction: string): string => {
  const said = direction.split("\n")[0]!.trim();
  return said.length > 80 ? `${said.slice(0, 79)}…` : said;
};

/**
 * Forks a message a person picked in the app into a conversation of its own: the fork keeps the history up to the
 * message, runs where its parent runs, and is listed and opened like any other conversation of the session; the
 * person's direction is their first message there. A direction is required: nothing is forked without one.
 */
export async function forkFromApp(
  harness: Harness,
  input: {
    readonly conversationId: ConversationId;
    readonly entryId: EntryId;
    readonly direction: string;
    readonly by: string;
  },
  context: Context,
): Promise<{ readonly conversationId: ConversationId }> {
  const said = input.direction.trim();
  if (said === "") throw new Error("Say what should be different before forking.");
  await harness.root(context);
  harness.resume();
  const requestId = `app-fork-${input.conversationId}-${input.entryId}`;
  const conversationId = await harness.commit(async (tx) => {
    const at = await tx.entry(input.entryId);
    if (at === undefined || at.conversationId !== input.conversationId) {
      throw new Error("That message is not in this conversation.");
    }
    // A result stands for no message of its own: a fork from it would end the history on a call nobody answered.
    if (at.kind === "pi.tool-result") {
      throw new Error("A tool result is not a message: fork the message it answers.");
    }
    return forkInTx(tx, input.conversationId, input.entryId, requestId, said);
  }, context);
  const fork = await harness.conversation(conversationId, context);
  await fork?.submit(
    { type: "input", content: `[${input.by}]\n${said}`, whenBusy: "followUp", requestId },
    context,
  );
  return { conversationId };
}

async function forkInTx(
  tx: Tx,
  parent: ConversationId,
  entry: EntryId,
  requestId: string,
  direction: string,
): Promise<ConversationId> {
  const anchor = await tx.createTask(Anchor, null, {
    ...BACKGROUND,
    conversationId: ROOT_CONVERSATION_ID,
  });
  const fork = await tx.forkConversation(parent, entry, {
    ownership: { kind: "task", taskId: anchor },
  });
  // A fork runs what its parent runs now, not the agent stored as of the message it forks from: an extension or tool
  // the parent gained since (a deploy's, say) reaches the fork too.
  // A document is a live proxy: copy its JSON value.
  const current = JSON.parse(JSON.stringify(await tx.doc(AgentDoc, parent))) as object;
  const agent = await tx.doc(AgentDoc, fork.id);
  Object.assign(agent, current);
  // Except the tools of the parent's extensions: each belongs to the bot that wrote it (docs/adr/0003-extensions-and-laptops.md).
  const own = new Set(extensionToolsOf((await tx.doc(BotExtensions)).extensions, parent));
  if (Array.isArray(agent.tools)) agent.tools = agent.tools.filter((tool) => !own.has(tool));
  await inheritComputer(tx, parent, fork.id);
  const made = await tx.doc(ConversationForks, requestId, null);
  made.conversationId = fork.id;
  made.parent = parent;
  made.entry = entry;
  const title = forkTitle(direction);
  if (title !== "") (await tx.doc(MadeForks)).forks[String(fork.id)] = { parent, entry, title };
  return fork.id;
}
