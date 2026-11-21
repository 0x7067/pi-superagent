import type { Context } from "@earendil-works/chord/context";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  type DocumentReader,
  section,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";

/**
 * What a bot keeps between conversations, as Grok Bot's Bots do (https://docs.x.ai/grok-bot/bots#what-a-bot-remembers):
 * the lasting rules it was given, the person's preferences, facts about them, and a dated log of its work. A bot saves
 * on its own and says nothing about it; a person asks what it remembers and tells it to forget. A note is the bot's own
 * words, never a secret: passwords, tokens and card numbers are not memory.
 */
export type MemoryKind = "rule" | "preference" | "fact" | "log";

export type MemoryNote = {
  /** `m<tool task id>`: the call that saved it, so a replayed call finds its note instead of saving a second. */
  readonly id: string;
  readonly kind: MemoryKind;
  readonly text: string;
  /** When it was saved, in Unix milliseconds. */
  readonly at: number;
  /**
   * The bot that saved a shared note. Deleting a bot erases the shared facts it saved, as Grok Bot's deletion does
   * ("including the shared facts it saved for your other Bots", https://docs.x.ai/grok-bot/bots#delete-a-bot). A note
   * an older version saved has none and stays.
   */
  readonly by?: ConversationId;
  /**
   * A rule about the bot's job that a copy of the bot should follow too: what a template carries
   * (src/templates.ts). Never set on what the bot knows about the person.
   */
  readonly shareable?: boolean;
};

export type MemoryValue = { notes: MemoryNote[] };

/** One bot's memory: the conversation that is the bot holds it, so deleting the bot deletes its memory. */
export const BotMemory = defineDoc<MemoryValue>({
  kind: "app.bot-memory",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A conversation forked from a bot starts with what the bot knew when it was forked.
  fork: "current",
  initial: () => ({ notes: [] }),
  checkpointWhen: () => false,
});

/**
 * What every bot of the workspace knows: the few facts about the person that no bot should ask twice, such as their name
 * and time zone. Grok Bot keeps the same split ("A few facts, like your name and time zone, are shared by all your
 * Bots", https://docs.x.ai/grok-bot/bots#across-chats-bots-and-calls).
 */
export const SharedMemory = defineDoc<MemoryValue>({
  kind: "app.shared-memory",
  version: 1,
  scope: "session",
  initial: () => ({ notes: [] }),
  checkpointWhen: () => false,
});

/** A note is a sentence or two: a longer one is a document, which belongs in a file. */
export const MAX_NOTE_CHARACTERS = 500;
/** What one bot keeps. Past it, the oldest log notes go first; lasting notes go only when the bot forgets them. */
export const MAX_BOT_NOTES = 200;
/** What every bot shares: few facts, by design. */
export const MAX_SHARED_NOTES = 30;
/** How many log notes the prompt shows: the newest, so the prompt stays bounded as the log grows. */
export const LOG_NOTES_SHOWN = 30;

export const REMEMBER_TOOL_NAME = "remember";
export const FORGET_TOOL_NAME = "forget";

const KINDS: readonly MemoryKind[] = ["rule", "preference", "fact", "log"];

const noteId = (taskId: number): string => `m${taskId}`;

const store = (shared: boolean | undefined) => (shared === true ? "shared" : "bot");

async function memoryOf(
  tx: Tx,
  conversationId: ConversationId,
  where: "bot" | "shared",
): Promise<MemoryValue> {
  return where === "shared" ? await tx.doc(SharedMemory) : await tx.doc(BotMemory, conversationId);
}

/**
 * Adds a note and keeps the store within its bound. A bot's log is a log: its oldest notes leave to make room. Lasting
 * notes (rules, preferences, facts) leave only when the bot forgets them, so a full store refuses a new one and says so.
 */
export function addNote(
  memory: MemoryValue,
  note: MemoryNote,
  limit: number,
): "saved" | "already" | "full" {
  if (memory.notes.some(({ id }) => id === note.id)) return "already";
  if (memory.notes.length >= limit) {
    const oldestLog = memory.notes.findIndex(({ kind }) => kind === "log");
    if (oldestLog === -1) return "full";
    memory.notes.splice(oldestLog, 1);
  }
  memory.notes.push(note);
  return "saved";
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export const rememberTool: ToolRegistration = {
  name: REMEMBER_TOOL_NAME,
  description:
    "Save one note to your memory, kept across every conversation with you. Save on your own, without announcing it, " +
    "when you learn something worth keeping: a lasting rule a person gives you (kind rule: anything said as 'from now " +
    "on', 'always' or 'never'), a preference (kind preference), a fact about them or their work (kind fact), or a " +
    "one-line entry for the log of what you did for them (kind log, after finishing a piece of work). Set shared to " +
    "true only for a fact every bot of this workspace needs, such as the person's name or time zone. Never save a " +
    "password, token, key or card number.",
  parameters: obj({
    kind: oneOf(["rule", "preference", "fact", "log"]),
    text: str({
      description: `The note, in your own words, at most ${MAX_NOTE_CHARACTERS} characters`,
    }),
    shared: opt(bool({ description: "true to share the fact with every bot of the workspace" })),
    shareable: opt(
      bool({
        description:
          "For a rule only: true when the rule is about your job, not the person, so a copy of you made from a " +
          "template should follow it too",
      }),
    ),
  }),
  replay: "safe",
  execute: async (
    args: {
      readonly kind: MemoryKind;
      readonly text: string;
      readonly shared?: boolean;
      readonly shareable?: boolean;
    },
    api,
    context,
  ) => {
    const words = args.text.trim();
    if (words === "") return text("Nothing saved: the note is empty.");
    if (words.length > MAX_NOTE_CHARACTERS) {
      return text(
        `Nothing saved: a note holds at most ${MAX_NOTE_CHARACTERS} characters. Shorten it, or keep the detail in a file.`,
      );
    }
    const where = store(args.shared);
    const note: MemoryNote = {
      id: noteId(api.taskId),
      kind: args.kind,
      text: words,
      at: api.now(),
      ...(where === "shared" ? { by: api.conversationId } : {}),
      ...(args.kind === "rule" && args.shareable === true ? { shareable: true } : {}),
    };
    const outcome = await api.commit(
      async (tx) =>
        addNote(
          await memoryOf(tx, api.conversationId, where),
          note,
          where === "shared" ? MAX_SHARED_NOTES : MAX_BOT_NOTES,
        ),
      context,
    );
    if (outcome === "full") {
      return text(
        `Nothing saved: ${where === "shared" ? "the shared memory" : "your memory"} is full of lasting notes. Forget ` +
          "one that no longer holds, then save this one.",
      );
    }
    return { ...text(`Saved as ${note.id}.`), details: { note, where } };
  },
};

export const forgetTool: ToolRegistration = {
  name: FORGET_TOOL_NAME,
  description:
    "Remove a note from your memory, or from the shared memory, by its id (shown as [m…] in your memory). Use it when " +
    "a person asks you to forget something, or when a note no longer holds.",
  parameters: obj({ id: str({ description: "The note's id, such as m12" }) }),
  replay: "safe",
  execute: async ({ id }: { readonly id: string }, api, context) => {
    const removed = await api.commit(async (tx) => {
      for (const where of ["bot", "shared"] as const) {
        const memory = await memoryOf(tx, api.conversationId, where);
        const index = memory.notes.findIndex((note) => note.id === id);
        if (index !== -1) {
          memory.notes.splice(index, 1);
          return where;
        }
      }
      return undefined;
    }, context);
    return removed === undefined
      ? text(`No note ${id} is in your memory or the shared memory.`)
      : text(`Forgot ${id}.`);
  },
};

/**
 * Removes the shared notes one bot saved, for its deletion: its own memory goes with its conversation, and this is the
 * part of it that lives in the workspace's document. Returns how many went.
 */
export async function forgetSharedNotesOf(tx: Tx, bot: ConversationId): Promise<number> {
  const shared = await tx.doc(SharedMemory);
  const kept = shared.notes.filter((note) => note.by !== bot);
  const removed = shared.notes.length - kept.length;
  if (removed > 0) shared.notes = kept;
  return removed;
}

const HEADINGS: Record<MemoryKind, string> = {
  rule: "Lasting rules (follow them)",
  preference: "Preferences",
  fact: "Facts",
  log: "Log of your work, newest last",
};

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

const lines = (notes: readonly MemoryNote[], kind: MemoryKind): string[] =>
  notes
    .filter((note) => note.kind === kind)
    .slice(kind === "log" ? -LOG_NOTES_SHOWN : 0)
    .map((note) => `- [${note.id}] ${kind === "log" ? `${day(note.at)}: ` : ""}${note.text}`);

/** The memory as the prompt shows it: the bot's notes by kind, then what every bot shares. */
export function renderMemory(own: readonly MemoryNote[], shared: readonly MemoryNote[]): string {
  const parts = [
    "Your memory, kept across every conversation with you. Save to it with `remember` on your own, without " +
      "announcing it, and remove a note with `forget` when a person asks or it no longer holds. Asked what you " +
      "remember, answer from it. It is what you were told, not a source of truth: check what can change.",
  ];
  for (const kind of KINDS) {
    const kept = lines(own, kind);
    if (kept.length > 0) parts.push(`${HEADINGS[kind]}:\n${kept.join("\n")}`);
  }
  const common = KINDS.flatMap((kind) => lines(shared, kind));
  if (common.length > 0) parts.push(`Shared by every bot of this workspace:\n${common.join("\n")}`);
  if (parts.length === 1) parts.push("You remember nothing yet.");
  return parts.join("\n\n");
}

async function readMemory(
  read: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<{ own: readonly MemoryNote[]; shared: readonly MemoryNote[] }> {
  const own = await read.snapshot(BotMemory, conversationId, context);
  const shared = await read.snapshot(SharedMemory, context);
  return { own: own?.notes ?? [], shared: shared?.notes ?? [] };
}

/** The tools and the prompt section that give a bot its memory. */
export const memoryTools = [rememberTool, forgetTool];

export const memoryExtension = defineExtension({
  name: "memory",
  tools: memoryTools,
  sections: [
    section("memory", async ({ conversationId, read }, context) => {
      const { own, shared } = await readMemory(read, conversationId, context);
      return renderMemory(own, shared);
    }),
  ],
});
