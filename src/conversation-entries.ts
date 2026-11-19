// Reading a conversation's entries as the main agent sees them from outside: the ids it can fork at, and what each
// entry carries. An image is the part that matters: a provider refuses a payload whose image bytes are not what the
// entry declares, and the transcript is resent every turn, so a poisoned entry stops every later request. The reader
// says what an entry's image claims to be, how many bytes it holds, and what those bytes actually are.
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { int, obj, oneOf, opt } from "@earendil-works/pi-schema";
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
  type ConversationId,
  type EntryRecord,
  type Harness,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { isChat } from "./person-chat.ts";
import {
  inSession,
  parseScheduledInstruction,
  personInput,
  workItemFailure,
  WORKER_INPUT_KIND,
} from "./protocol.ts";

/** Entries one window shows at most: the same bound a transcript page has. */
const MAX_WINDOW = 100;
const DEFAULT_WINDOW = 20;
/** The whole reply is cut to these, as `work_item_result` is. */
const MAX_CHARS = 20_000;
const DEFAULT_CHARS = 4_000;
const EXCERPT_CHARS = 240;
const ARGUMENTS_CHARS = 120;

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max)}…[+${value.length - max} chars]`;

/** One line of prose: a transcript excerpt never breaks the one-entry-per-line shape. */
const oneLine = (value: string): string => value.replace(/\s*\n\s*/g, " ⏎ ").trim();

/** The speaker the session puts in front of a person's prompt: "[kim]\ncontent". */
const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;

function partText(part: unknown): string {
  if (typeof part !== "object" || part === null) return "";
  const { type } = part as { type?: unknown };
  return type === "text" && typeof (part as { text?: unknown }).text === "string"
    ? (part as { text: string }).text
    : "";
}

function messageText(message: Message | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map(partText).filter(Boolean).join("\n");
}

const IMAGE_MAGIC: ReadonlyArray<readonly [string, string]> = [
  ["\x89PNG", "image/png"],
  ["\xFF\xD8\xFF", "image/jpeg"],
  ["GIF8", "image/gif"],
  ["BM", "image/bmp"],
  ["%PDF", "application/pdf"],
  ["II*", "image/tiff"],
  ["MM\0", "image/tiff"],
  ["\x1F\x8B", "application/gzip"],
];

/** The base64 of an image part, without a `data:` prefix some clients put in front of it. */
const payload = (data: string): string => data.replace(/^data:[^,]*,/, "");

/** What a run of base64 actually holds, from the first bytes of its decoded form. */
export function sniffBytes(data: string): string | undefined {
  let head: string;
  try {
    head = atob(
      payload(data)
        .slice(0, 24)
        .replace(/[^A-Za-z0-9+/]/g, ""),
    );
  } catch {
    return undefined;
  }
  if (head.length < 2) return undefined;
  for (const [magic, type] of IMAGE_MAGIC) if (head.startsWith(magic)) return type;
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WAVE") return "audio/wav";
  if (head.startsWith("\0asm")) return "application/wasm";
  const printable = /^[\t\n\r -~]*$/.test(head);
  if (!printable) return undefined;
  return head.trimStart().startsWith("<") ? "text, markup or SVG" : "text";
}

/** How many bytes a base64 string's data holds, or undefined when it is not base64 at all. */
export function base64Bytes(data: string): number | undefined {
  const base64 = payload(data);
  if (base64.length === 0) return 0;
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return undefined;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

const byteWords = (count: number): string =>
  `${count.toLocaleString("en-US")} byte${count === 1 ? "" : "s"}`;

/** What one image part is: what it claims to be, its size, and what its bytes actually are. */
export function imageFacts(part: { readonly mimeType?: unknown; readonly data?: unknown }): string {
  const declared = typeof part.mimeType === "string" ? part.mimeType : "no media type";
  const data = typeof part.data === "string" ? part.data : undefined;
  if (data === undefined) return `image declared ${declared}, but its bytes are missing`;
  const size = base64Bytes(data);
  const actual = size === undefined || size === 0 ? undefined : sniffBytes(data);
  const measured =
    size === undefined
      ? "size unreadable (not base64)"
      : size === 0
        ? "it is empty"
        : byteWords(size);
  const real = actual === undefined ? "bytes are not a known image type" : `bytes are ${actual}`;
  const mismatch = actual !== undefined && size !== undefined && size > 0 && actual !== declared;
  return `image declared ${declared}, ${measured}, ${real}${mismatch ? " — they are not what the entry declares" : ""}`;
}

/** Every image an entry carries, each described by `imageFacts`. */
export function entryImages(entry: EntryRecord): string[] {
  const found: string[] = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "user" && message.role !== "toolResult") continue;
    if (typeof message.content === "string") continue;
    for (const part of message.content)
      if ((part as { type?: unknown }).type === "image")
        found.push(imageFacts(part as { mimeType?: unknown; data?: unknown }));
  }
  return found;
}

function toolCalls(entry: EntryRecord): string[] {
  const calls: string[] = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall") continue;
      calls.push(`${part.name}(${clip(JSON.stringify(part.arguments), ARGUMENTS_CHARS)})`);
    }
  }
  return calls;
}

/** Who or what wrote an entry, and its words without the speaker the session puts in front of them. */
function voice(entry: EntryRecord): { role: string; author?: string; words: string } {
  const person = personInput(entry);
  if (person !== undefined)
    return {
      role: person.author === "" ? "system" : "user",
      ...(person.author === "" ? {} : { author: person.author }),
      words: person.text,
    };
  const failure = workItemFailure(entry);
  if (failure !== undefined)
    return {
      role: "failure",
      words: failure.error === undefined ? failure.message : `${failure.message} ${failure.error}`,
    };
  const whole = (entry.model ?? []).map(messageText).filter(Boolean).join("\n\n");
  const scheduled = parseScheduledInstruction(whole);
  const words = scheduled ?? whole;
  const speaker = SPEAKER.exec(words);
  const role = ResetEntry.is(entry)
    ? "reset"
    : CompactionEntry.is(entry)
      ? "compaction"
      : ToolResultEntry.is(entry)
        ? "tool"
        : AssistantEntry.is(entry)
          ? "assistant"
          : UserEntry.is(entry) || speaker !== null
            ? "user"
            : SystemEntry.is(entry)
              ? "system"
              : entry.kind;
  return {
    role,
    ...(speaker === null ? {} : { author: speaker[1]! }),
    words: speaker === null ? words : words.slice(speaker[0].length),
  };
}

function when(entry: EntryRecord): string {
  const stamp = personInput(entry)?.at ?? entry.model?.[0]?.timestamp;
  if (stamp === undefined || stamp <= 0) return "time unknown";
  return `${new Date(stamp).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** One entry as one line: its id, who or what wrote it, when, its words, the tools it called and its images. */
export function describeEntry(entry: EntryRecord): string {
  const { role, author, words } = voice(entry);
  const called = toolCalls(entry);
  const result = (entry.model ?? []).find((message) => message.role === "toolResult") as
    | { toolName?: unknown; isError?: unknown }
    | undefined;
  return [
    `#${entry.id} ${role}${author === undefined ? "" : ` (${author})`}`,
    when(entry),
    ...(entry.kind === WORKER_INPUT_KIND ? ["worker input"] : []),
    ...(result === undefined
      ? []
      : [
          `${result.isError === true ? "failed " : ""}${
            typeof result.toolName === "string" ? result.toolName : "tool"
          } result`,
        ]),
    ...(oneLine(words) === "" ? [] : [`"${clip(oneLine(words), EXCERPT_CHARS)}"`]),
    ...(called.length === 0 ? [] : [`calls ${called.join(", ")}`]),
    ...entryImages(entry),
  ].join(" · ");
}

/** One entry a reader could not describe: it says so instead of failing the whole read. */
function describeUnreadable(entry: EntryRecord, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `#${entry.id} unreadable: ${oneLine(reason)}`;
}

/** What a conversation holds, as one bounded window of its entries, or plain words for one that does not exist. */
export async function readEntries(
  api: Pick<Harness, "snapshot"> & {
    commit: <T>(run: (tx: Tx) => T | Promise<T>, context: Context) => Promise<T>;
  },
  input: {
    readonly conversation: number;
    readonly limit?: number;
    readonly order?: "newest" | "oldest";
    readonly maxChars?: number;
  },
  context: Context,
): Promise<string> {
  const id = input.conversation as ConversationId;
  const limit = Math.min(MAX_WINDOW, Math.max(1, input.limit ?? DEFAULT_WINDOW));
  const newestFirst = input.order !== "oldest";
  const max = Math.min(MAX_CHARS, Math.max(1, input.maxChars ?? DEFAULT_CHARS));
  const personChat = await isChat(api, id, context);
  const page = await api.commit(async (tx) => {
    const record = await tx.conversation(id);
    if (record === undefined || (!inSession(record) && !personChat)) return undefined;
    const entries = await tx.scanEntries(
      { conversationId: id, order: newestFirst ? "descending" : "ascending" },
      limit,
    );
    return { entries: entries.items, more: entries.next !== undefined };
  }, context);
  if (page === undefined) return `Conversation ${input.conversation} does not exist.`;
  if (page.entries.length === 0) return `Conversation ${id} has no entries.`;
  const lines = page.entries.map((entry) => {
    try {
      return describeEntry(entry);
    } catch (error) {
      return describeUnreadable(entry, error);
    }
  });
  const heading = `Conversation ${id}, ${newestFirst ? "newest" : "oldest"} ${lines.length} entr${
    lines.length === 1 ? "y" : "ies"
  } first, ${newestFirst ? "ids descending" : "ids ascending"}:`;
  const kept: string[] = [];
  let size = heading.length;
  for (const [at, line] of lines.entries()) {
    if (size + line.length + 1 > max) {
      const dropped = lines.length - kept.length;
      if (kept.length === 0) {
        kept.push(clip(line, Math.max(200, max)));
        break;
      }
      kept.push(`…[${dropped} more entr${dropped === 1 ? "y" : "ies"} not shown: raise maxChars]`);
      break;
    }
    kept.push(line);
    size += line.length + 1;
    if (at === lines.length - 1 && page.more)
      kept.push(`…[more entries ${newestFirst ? "older" : "newer"} than these: raise limit]`);
  }
  return [heading, ...kept].join("\n");
}

/** Reads a conversation's entries by id: the window, its ids, and what each entry's image actually is. */
export const conversationEntriesTool: ToolRegistration = {
  name: "conversation_entries",
  description:
    "Read the entries of any conversation of this session by its id (the chat number work_items shows as " +
    "/chat/…): each entry's id, who or what wrote it, when, a short excerpt, the tools it called, and what its " +
    "image is — its declared media type, its size, and the media type its bytes actually are. Read the newest " +
    "entries first, or order=oldest to start from the top. The ids are what conversation_fork forks at.",
  parameters: obj({
    conversation: int({ description: "The conversation id, such as 26721", minimum: 1 }),
    limit: opt(
      int({
        description: `How many entries: default ${DEFAULT_WINDOW}, max ${MAX_WINDOW}`,
        minimum: 1,
      }),
    ),
    order: opt(oneOf(["newest", "oldest"], { description: "newest (default) or oldest first" })),
    maxChars: opt(int({ description: `default ${DEFAULT_CHARS}, max ${MAX_CHARS}`, minimum: 1 })),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const input = args as {
      conversation: number;
      limit?: number;
      order?: "newest" | "oldest";
      maxChars?: number;
    };
    return text(await readEntries(api, input, context));
  },
};
