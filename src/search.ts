import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import {
  AssistantEntry,
  configure,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Cursor,
  defineExtension,
  type EntryRecord,
  type ToolExecutionApi,
  type ToolRegistration,
  UserEntry,
} from "@earendil-works/pi-durable";
import { emptyAnswerHooks, isEmptyAnswerNudge } from "./empty-answer.ts";
import { outputCapHooks } from "./output-cap.ts";
import { isChat } from "./person-chat.ts";
import { botPost, isOwnReply, personInput, type SearchMatch, turnOpener } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";

export const SEARCH_CONVERSATIONS_TOOL_NAME = "search_conversations";
export const SEARCH_HISTORY_TOOL_NAME = "search_history";

const PAGE_SIZE = 50;
const MAX_MATCHES = 20;
const SNIPPET_RADIUS = 80;

export type ConversationMatch = SearchMatch;

/** The speaker the Session puts in front of a person's prompt: "[kim]\ncontent". */
const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;

/** A delivery turn an older version ran carries the harness's words rather than a person's, and is not searched. */
const INTERNAL_DELIVERY = /^(?:Current time: \S+\.?\n\n)?Delivery turn: /;

function messageText(message: Message | undefined): string {
  if (message === undefined || message.role === "toolResult") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function snippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function invokesHistorySearch(entry: EntryRecord): boolean {
  if (!AssistantEntry.is(entry)) return false;
  return (
    entry.model?.some(
      (message) =>
        message.role === "assistant" &&
        message.content.some(
          (part) => part.type === "toolCall" && part.name === SEARCH_HISTORY_TOOL_NAME,
        ),
    ) ?? false
  );
}

/**
 * Turns as the chat draws them (`turnOpener`, src/client/session-state.ts `chatEntries`): a person's message, a
 * scheduled instruction or a handoff opens one, and so does a group's message to a member bot; the empty-answer nudge
 * and the host's own lines go on inside the turn they follow.
 */
const startsTurn = (entry: EntryRecord): boolean => turnOpener(entry) !== undefined;

function match(entry: EntryRecord, term: string): ConversationMatch | undefined {
  // A reply (src/reply.ts) is the bot's message: what the person read.
  const reply = isOwnReply(entry) ? botPost(entry) : undefined;
  if (reply !== undefined) {
    const index = reply.text.toLowerCase().indexOf(term);
    if (index === -1) return undefined;
    return {
      conversationId: entry.conversationId,
      entryId: entry.id,
      role: "assistant",
      snippet: snippet(reply.text, index, term.length),
      at: reply.at,
    };
  }
  const person = personInput(entry);
  if (person !== undefined) {
    const index = person.text.toLowerCase().indexOf(term);
    if (index === -1) return undefined;
    return {
      conversationId: entry.conversationId,
      entryId: entry.id,
      role: "user",
      ...(person.author === "" ? {} : { author: person.author }),
      snippet: snippet(person.text, index, term.length),
      at: person.at ?? entry.model?.[0]?.timestamp ?? 0,
    };
  }
  const role = UserEntry.is(entry) ? "user" : AssistantEntry.is(entry) ? "assistant" : undefined;
  // The nudge carries the harness's words rather than a person's.
  if (role === undefined || isEmptyAnswerNudge(entry)) return undefined;
  const whole = messageText(entry.model?.[0]);
  if (role === "user" && INTERNAL_DELIVERY.test(whole)) return undefined;
  // A person's prompt is stored under their name; the name is told apart, so a snippet from deep in the message keeps it.
  const spoken = role === "user" ? SPEAKER.exec(whole) : null;
  const text = spoken === null ? whole : whole.slice(spoken[0].length);
  const index = text.toLowerCase().indexOf(term);
  if (index === -1) return undefined;
  return {
    conversationId: entry.conversationId,
    entryId: entry.id,
    role,
    ...(spoken?.[1] === undefined ? {} : { author: spoken[1] }),
    snippet: snippet(text, index, term.length),
    at: entry.model?.[0]?.timestamp ?? 0,
  };
}

async function searchConversation(
  api: Pick<ToolExecutionApi, "commit">,
  conversationId: ConversationId,
  needle: string,
  context: Context,
): Promise<{ readonly matches: readonly ConversationMatch[]; readonly truncated: boolean }> {
  const matches: ConversationMatch[] = [];
  const appendTurn = (turn: readonly EntryRecord[]): boolean => {
    if (turn.some(invokesHistorySearch)) return false;
    // A turn a group's message opened is the group's: the bot's own chat draws none of its words, so none is found.
    // Entries are newest first, so the turn's opener is its last.
    const opener = turn.at(-1);
    if (opener !== undefined && turnOpener(opener) === "group") return false;
    // In a turn that replied, the bot's other text is its working notes, which the person never read.
    const replied = turn.some(isOwnReply);
    for (const entry of turn) {
      if (replied && AssistantEntry.is(entry)) continue;
      const found = match(entry, needle);
      if (found === undefined) continue;
      if (matches.length === MAX_MATCHES) return true;
      matches.push(found);
    }
    return false;
  };
  let turn: EntryRecord[] = [];
  let entryCursor: Cursor | undefined;
  do {
    const entries = await api.commit(
      (tx) => tx.scanEntries({ conversationId }, PAGE_SIZE, entryCursor),
      context,
    );
    for (const entry of entries.items) {
      // Entries are newest-first. Reaching the user or person-input entry completes one whole turn.
      turn.push(entry);
      if (startsTurn(entry)) {
        if (appendTurn(turn)) return { matches, truncated: true };
        turn = [];
      }
    }
    entryCursor = entries.next;
  } while (entryCursor !== undefined);
  if (appendTurn(turn)) return { matches, truncated: true };
  return { matches, truncated: false };
}

/**
 * Case-insensitive substring search over the ordinary turns of the main conversation and every chat a person started. Every turn that invokes history search is skipped, so search questions and answers
 * derived from earlier searches never become evidence. Each page is read in its own commit so a scan never holds the
 * Session's commit line for long.
 */
export async function searchConversations(
  api: Pick<ToolExecutionApi, "commit" | "snapshot">,
  term: string,
  context: Context,
): Promise<{ readonly matches: readonly ConversationMatch[]; readonly truncated: boolean }> {
  const needle = term.trim().toLowerCase();
  if (needle.length === 0) throw new Error("Search term must contain text");
  // Chats a person started are conversations of their own, so what was said in them is found here too. The marker is
  // read, never drafted: a draft would write an empty document on a conversation that is no chat.
  const chatConversationIds: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await api.commit((tx) => tx.scanConversations({}, PAGE_SIZE, cursor), context);
    for (const record of page.items) {
      if (await isChat(api, record.id, context)) chatConversationIds.push(record.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  const conversationIds = [
    ...new Set<ConversationId>([ROOT_CONVERSATION_ID, ...chatConversationIds]),
  ];
  const collected: ConversationMatch[] = [];
  let truncated = false;
  for (const conversationId of conversationIds) {
    const found = await searchConversation(api, conversationId, needle, context);
    collected.push(...found.matches);
    if (found.truncated) truncated = true;
  }
  collected.sort((a, b) => b.entryId - a.entryId);
  if (collected.length > MAX_MATCHES) {
    return { matches: collected.slice(0, MAX_MATCHES), truncated: true };
  }
  return { matches: collected, truncated };
}

export const searchConversationsTool: ToolRegistration = {
  name: SEARCH_CONVERSATIONS_TOOL_NAME,
  description:
    "Find user and assistant messages containing a term in the main conversation and in the chats a person " +
    "started. " +
    `Case-insensitive substring match; returns at most ${MAX_MATCHES} matches with snippets.`,
  parameters: obj({
    term: str({ description: "Word or phrase to find, for example postgres" }),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const { term } = args as { term: string };
    const result = await searchConversations(api, term, context);
    return { output: [{ type: "text", text: JSON.stringify(result) }] };
  },
};

export const conversationSearchExtension = defineExtension({
  name: "conversation-search",
  tools: [searchConversationsTool],
  // The history search runs in a child that selects only this extension: its answers need the bound too.
  hooks: [...outputCapHooks, ...emptyAnswerHooks],
});

/**
 * Delegates a history search to a subagent: a child conversation owned by this tool call, which searches with
 * `search_conversations` and answers. The parent receives only the answer, not the raw matches.
 */
export const searchHistoryTool: ToolRegistration = {
  name: SEARCH_HISTORY_TOOL_NAME,
  description:
    "Search ordinary conversation turns in this session to answer a question about earlier discussions. " +
    "A subagent searches the conversations and replies with a short answer that cites conversation IDs.",
  parameters: obj({
    question: str({ description: "What to find out from past conversations" }),
  }),
  // Safe to rerun after a crash: a rerun finds the child it created and the submission it made.
  replay: "safe",
  execute: async (args, api, context) => {
    const { question } = args as { question: string };
    const childId: ConversationId = await api.commit(async (tx) => {
      // Ownership is the durable record of the child, so a rerun reuses it instead of creating another.
      const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
      if (existing !== undefined) return existing.id;
      const child = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId },
      });
      await configure(tx, child.id, {
        extensions: [conversationSearchExtension],
        tools: [searchConversationsTool],
      });
      return child.id;
    }, context);
    // A UI watching the parent sees the child in the call's details.
    await api.details({ conversationId: childId }, context);

    const child = await api.conversation(childId, context);
    if (child === undefined) throw new Error(`Search conversation ${childId} is missing`);
    const submission = await child.submit(
      {
        type: "input",
        content:
          `Answer this question using search_conversations: ${question}\n\n` +
          "Try a few relevant terms. Reply briefly, cite conversation IDs, and say so if nothing relevant was found.",
        // The task ID is stable across reruns, so a rerun gets back this submission.
        requestId: `${HOST_REQUEST_PREFIX.searchHistory}${api.taskId}`,
      },
      context,
    );
    const settled = await submission.wait(context);
    if (settled.status !== "done" || settled.type !== "input") {
      throw new Error(`History search did not answer: ${settled.status}`);
    }
    const answer = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    const text = messageText(answer?.model?.[0] as AssistantMessage | undefined);
    return {
      output: [{ type: "text", text }],
      details: { conversationId: childId },
    };
  },
};
