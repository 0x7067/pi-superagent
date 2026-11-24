import {
  checkPromptImage,
  imageDroppedNote,
  IMAGE_PROBLEMS,
  MODEL_IMAGE_TYPES,
  type ModelImageType,
} from "./image.ts";
import { assertValidOp, type Op } from "@earendil-works/chord/delta";
import { UserEntry } from "@earendil-works/pi-durable/entries";
import type {
  BlockedReason,
  ConversationView,
  Cursor,
  EntryRecord,
  InboxState,
  TaskGraphNode,
  TaskGraphState,
} from "@earendil-works/pi-durable";

export const ROOT_CONVERSATION_ID = 1;

/**
 * Why a session closes a socket with code 1008: the device token that opened it was revoked (src/devices.ts). The app
 * forgets that token and asks for another rather than reconnecting with it.
 */
export const DEVICE_SIGNED_OUT = "This device was signed out";
export const REPOSITORY_RESET_CLOSE = "The repository workspace was reset. Reload to continue.";

/**
 * What the model reads when the person denied a call (src/approvals.ts), and how the app tells a denied call from one
 * that failed: it shows the call as Denied, not as a failure, and leaves these words to the model.
 */
export const DENIED_CALL =
  "The person denied this, so it was not done. Do not try it again or ask about it until they send another message.";

/**
 * A bot's picture (ADR 0001, "A bot is a chat a person keeps"): one of these characters, which every platform draws
 * without an image to load. Grok Bot lets a person pick a shape and colour for a new Bot's picture
 * (https://docs.x.ai/grok-bot/bots#create-a-bot); a fixed set of emoji is the same choice with nothing to store or
 * generate.
 */
export const BOT_PICTURES = [
  "🤖",
  "🦊",
  "🦉",
  "🐙",
  "🐝",
  "🌱",
  "🔭",
  "📚",
  "🧭",
  "🛠️",
  "🎨",
  "📈",
] as const;
export type BotPicture = (typeof BOT_PICTURES)[number];

/** The main conversation is the workspace's primary bot, and these are its name and picture. */
export const MAIN_BOT_NAME = "Main";
export const MAIN_BOT_PICTURE: BotPicture = "🤖";

export const isBotPicture = (value: unknown): value is BotPicture =>
  typeof value === "string" && (BOT_PICTURES as readonly string[]).includes(value);

/** The picture a bot shows until a person picks one: the same for one conversation everywhere, and Main's never. */
export const defaultBotPicture = (conversationId: number): BotPicture =>
  BOT_PICTURES[1 + (conversationId % (BOT_PICTURES.length - 1))]!;

/** A group chat holds a person and this many bots (https://docs.x.ai/grok-bot/chat-and-collaboration#start-a-group-chat). */
export const MIN_GROUP_BOTS = 2;
export const MAX_GROUP_BOTS = 6;

/** How long a bot's name may be: a name, not a paragraph. The list draws one line of it. */
export const MAX_BOT_NAME_CHARACTERS = 80;

/** How long a bot's label may be: a role in a few words, such as `Bookkeeper`, drawn on one line under its name. */
export const MAX_BOT_LABEL_CHARACTERS = 40;

/** The kinds of the tasks the agent defines, which the Activity tab tells apart. */
export const TASK_KIND = {
  /** Runs one subagent; filed under the conversation that spawned it. */
  subagentRun: "app.subagent-run",
  /** Delivers a subagent's held progress; filed under the conversation that spawned it. */
  subagentFlush: "app.subagent-progress-flush",
  /** Owns a subagent's conversation and finishes at once. */
  anchor: "app.subagent-anchor",
  /** Sleeps until a scheduled instruction is due, then delivers it. */
  scheduledDelivery: "app.deliver-scheduled-instruction",
  /** Sleeps between the session's own looks at its work, which need no model turn. */
  supervisor: "app.session-supervisor",
  /** Sleeps through an event trigger's batch window, then sends what it gathered as one input. */
  triggerBatch: "app.event-trigger-batch",
} as const;

/**
 * One live task, with the conversation it works for when the server knows it: the subagent's for a subagent's tasks,
 * which the engine files under the conversation that started them.
 */
export type ActivityTask = TaskGraphNode & {
  readonly subject?: number;
  /** The name of the work it serves when its conversation has no other: a subagent's label. */
  readonly label?: string;
  /** A tool call parked at the approvals gate: the card it shows until a person answers. */
  readonly approval?: ApprovalCard;
};

/**
 * Why a call asks first. `question`: the bot asked the person something with `ask` (src/approvals.ts), and the answer
 * they type is the card's body. `extension`: the bot loads an extension it wrote (src/extensions.ts), and the card's
 * `code` is the code the person approves, or its change since they last approved it.
 */
export type ApprovalKind =
  | "message"
  | "action"
  | "delete"
  | "payment"
  | "settings"
  | "rule"
  | "question"
  | "extension";

/** What an outward call would do, as its approval card shows it. */
export type ApprovalOperation = {
  readonly kind: ApprovalKind;
  /** The operation a rule names: `gh pr comment`, `send_email`. */
  readonly action: string;
  readonly target?: string;
  /** One sentence for the card. */
  readonly title: string;
  readonly inputs: readonly { readonly label: string; readonly value: string }[];
  /**
   * The message a person may edit before it goes: the argument that holds it, what the card calls it, and its text. It
   * is not among `inputs`.
   */
  readonly body?: { readonly field: string; readonly label: string; readonly text: string };
  /** Code the person reads whole before they allow it: the file, or a line diff (`+ `, `- `, `  `, `⋯`) when `diff`. */
  readonly code?: { readonly text: string; readonly diff: boolean };
};

/** The card of a parked call: what it would do, and what the person may answer. */
export type ApprovalCard = ApprovalOperation & {
  readonly tool: string;
  /** When the call parked to ask, in Unix milliseconds: a list says how long it has waited. Absent on older cards. */
  readonly askedAt?: number;
  /** When the call stops waiting: work no person is in. Absent, it waits for an answer. */
  readonly expiresAt?: number;
  /** Whether Always allow may save a rule: not for a change of the rules, and not against an Ask first rule. */
  readonly offerAlways: boolean;
};

/**
 * The words the host sends a model whose turn ended with no words for the person and no tool call
 * (src/empty-answer.ts). They are a user message to the model, never a person's: a transcript shows them as the
 * host's own quiet line (`EMPTY_ANSWER_LINE`).
 */
export const EMPTY_ANSWER_NUDGE =
  "Your last turn ended with no words for the person and no tool call, so they saw nothing. Carry on: call the tool " +
  "you meant to call, or answer them.";

/** How a transcript shows the nudge to a person: a line the host wrote, not a message anyone sent. */
export const EMPTY_ANSWER_LINE =
  "The bot's turn ended with nothing to show, so it was asked to carry on.";

/** The longest message a person's edit on an approval card may carry. */
export const MAX_APPROVAL_BODY_CHARACTERS = 20_000;

/** Grok Bot's limits on Auto Review rules: 20 of each kind, each up to 1,000 characters of the person's words. */
export const MAX_APPROVAL_RULES = 20;
export const MAX_APPROVAL_RULE_CHARACTERS = 1_000;

/**
 * One Auto Review rule as a person reads and edits it: Ask first or Allow automatically, the person's words, and the
 * call it matches (a tool, and optionally an operation such as `gh pr comment`, a target such as `#12`, and text the
 * call's arguments contain).
 */
export interface ApprovalRuleSummary {
  readonly id: string;
  readonly effect: "ask" | "allow";
  readonly when: string;
  readonly tool: string;
  readonly operation?: string;
  readonly target?: string;
  readonly contains?: string;
}

/** The workspace's Auto Review: whether it is on, and its rules. */
export interface ApprovalRulesSummary {
  readonly autoReview: boolean;
  readonly rules: readonly ApprovalRuleSummary[];
}

/** A change a person makes to the rules, the same three the chat's `approval_rules` tool makes. */
export type ApprovalRulesChange =
  | ({ readonly action: "add" } & Omit<ApprovalRuleSummary, "id">)
  | { readonly action: "remove"; readonly id: string }
  | { readonly action: "auto_review"; readonly on: boolean };

/** Every live task of the session, keyed by its decimal id, as the Activity tab reads them. */
export interface ActivityGraph {
  readonly tasks: Readonly<Record<string, ActivityTask>>;
}
export const MAX_PROMPT_CHARACTERS = 100_000;
/** What an embedded page may propose to send at once: a click's worth of words, not a document. */
export const MAX_PAGE_MESSAGE_CHARACTERS = 4_000;
/** How long the grant a signed-in person opens a private Library item with stays good (src/pages.ts mints it). */
export const GRANT_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_REQUEST_ID_CHARACTERS = 256;
/** Entries one `conversation.entries` command may ask for. */
export const MAX_ENTRY_PAGE = 100;

/**
 * The image types the app's picker offers. Anything else a person attaches is converted to one of them or refused by
 * its name, before it costs a frame or a row of storage.
 */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/**
 * The image types a message may carry: the app's three, and GIF. Each is one the model takes inline, and the bytes of
 * every image are checked against it: see `checkPromptImage`.
 */
export type ImageType = ModelImageType;

/** An image a person attached to a message: its type, and its bytes in base64. */
export type PromptImage = {
  readonly type: ImageType;
  readonly data: string;
};

/**
 * A prepared image a draft holds: the file a person attached, in the host's durable store, as the message will read it.
 * A draft keeps the reference, not the bytes: the session's documents are no file host, and the file is already on the
 * device that attached it.
 */
export interface DraftImage {
  readonly path: string;
  readonly type: string;
  readonly name: string;
  readonly bytes: number;
}

/**
 * What a person was writing when they left, kept per person so a reload, a crash or another device finds it. The
 * conversation is part of it: a draft belongs to the chat it was written in, and reopening the app returns there.
 */
export interface Draft {
  readonly text: string;
  readonly quoteAuthor: string;
  readonly quoteText: string;
  readonly conversationId: number;
  readonly images: readonly DraftImage[];
}

/** The draft a person's snapshot carries: absent while they have written nothing. */
export const EMPTY_DRAFT: Draft = {
  text: "",
  quoteAuthor: "",
  quoteText: "",
  conversationId: 0,
  images: [],
};

/** Whether a draft holds nothing to restore. */
export const isDraftEmpty = (draft: Draft): boolean =>
  draft.text === "" &&
  draft.quoteAuthor === "" &&
  draft.quoteText === "" &&
  draft.images.length === 0;

/** An image as a message carries it for display: its media type, and its bytes in base64. */
export interface ImagePart {
  readonly type: string;
  readonly data: string;
}

/**
 * What one message may carry: a Durable Object's row and a socket frame are not a file host. Four images of 256 KB are
 * a phone's photo downscaled by the app, and 512 KB in all keeps a message's entry under the storage's row limit.
 */
export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_MESSAGE_IMAGE_BYTES = 512 * 1024;

/** The characters `bytes` take in base64, padded as each image's own block is. */
const base64Characters = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/** Why an image cannot be sent, in a person's words: the server's refusal is the one the app shows. */
export const IMAGE_REFUSALS = {
  type: "An image must be a PNG, JPEG, WebP or GIF.",
  size: `An image can be at most ${MAX_IMAGE_BYTES / 1024} KB.`,
  total: `The images of one message can be at most ${MAX_MESSAGE_IMAGE_BYTES / 1024} KB in all.`,
  count: `A message can carry at most ${MAX_IMAGES_PER_MESSAGE} images.`,
  convert: "That image could not be turned into a PNG, JPEG or WebP.",
} as const;

// JSON may escape each prompt code unit as six characters.
export const MAX_CLIENT_FRAME_CHARACTERS =
  MAX_PROMPT_CHARACTERS * 6 +
  MAX_IMAGES_PER_MESSAGE * (base64Characters(MAX_IMAGE_BYTES) + 64) +
  MAX_REQUEST_ID_CHARACTERS +
  1024;
/** The days of the week a routine can be restricted to, Monday first, as a recurrence stores them. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const WEEKDAY_NAMES: Readonly<Record<Weekday, string>> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

/** Which named group a set of days is: all seven, Monday to Friday, the weekend, or none of them. */
const daysGroup = (days: readonly Weekday[]): "all" | "weekdays" | "weekends" | undefined => {
  const has = (each: readonly Weekday[]) =>
    new Set(days).size === each.length && each.every((day) => days.includes(day));
  if (has(WEEKDAYS)) return "all";
  if (has(["mon", "tue", "wed", "thu", "fri"])) return "weekdays";
  if (has(["sat", "sun"])) return "weekends";
  return undefined;
};

/** The listed days by their short names, Monday first: `Mon, Wed, Fri`. */
const dayNames = (days: readonly Weekday[]): string =>
  WEEKDAYS.filter((day) => days.includes(day))
    .map((day) => WEEKDAY_NAMES[day])
    .join(", ");

/** The days a routine runs on, as a row's label starts: `Weekdays`, `Weekends`, `Every day`, `Mon, Wed, Fri`. */
export function daysLabel(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "Every day";
  if (group === "weekdays") return "Weekdays";
  if (group === "weekends") return "Weekends";
  return dayNames(days);
}

/** The days a routine runs on, inside a sentence: `every day`, `on weekdays`, `on Mon, Wed, Fri`. */
export function daysPhrase(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "every day";
  if (group === "weekdays") return "on weekdays";
  if (group === "weekends") return "on weekends";
  return `on ${dayNames(days)}`;
}

/**
 * The days as a summary's `every` reads after `Every `, for a client that predates `days`: `weekday`, `weekend day`,
 * `day`, `Mon, Wed, Fri`.
 */
export function daysEvery(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "day";
  if (group === "weekdays") return "weekday";
  if (group === "weekends") return "weekend day";
  return dayNames(days);
}

const SCHEDULED_INSTRUCTION_PREFIX = "Scheduled instruction due now: ";
const RECURRENCE_NOTE_PREFIX = "\n\nThis instruction recurs.";
const TRIAL_NOTE =
  "\n\nThis is a one-time test of the existing routine. Carry it out once and leave its schedule in place.";

/** Input submitted when a scheduled instruction is due. Self-contained; no system-prompt support needed. */
export function formatScheduledInstruction(scheduled: {
  readonly id: string;
  readonly instruction: string;
  readonly trial?: true;
  readonly recurrence?: {
    readonly cadence: {
      readonly unit: "minute" | "hour" | "day" | "week" | "month";
      readonly interval: number;
    };
    readonly timezone: string;
    readonly days?: readonly Weekday[];
    readonly time?: string;
  };
}): string {
  const text = `${SCHEDULED_INSTRUCTION_PREFIX}${scheduled.instruction}`;
  if (scheduled.trial) return `${text}${TRIAL_NOTE}`;
  if (scheduled.recurrence === undefined) return text;
  const {
    cadence: { interval, unit },
    days,
    time,
  } = scheduled.recurrence;
  const repeats =
    days === undefined
      ? `every ${interval} ${unit}${interval === 1 ? "" : "s"}`
      : `${daysPhrase(days)}${time === undefined ? "" : ` at ${time}`}`;
  return `${text}${RECURRENCE_NOTE_PREFIX} It repeats ${repeats} in ${scheduled.recurrence.timezone}. Its next occurrence is already scheduled, so nothing has to be scheduled to keep it going. Carry it out, then end this check by calling nothing_to_report on its own, or by replying when there is something to tell. A check that must look again may schedule a follow-up of itself instead: two in a run and three in a chain at most, because work nobody asked for must not multiply.`;
}

/** The instruction text of a scheduled delivery input, or `undefined` for ordinary input. */
export function parseScheduledInstruction(content: string): string | undefined {
  if (!content.startsWith(SCHEDULED_INSTRUCTION_PREFIX)) return undefined;
  const text = content.slice(SCHEDULED_INSTRUCTION_PREFIX.length);
  if (text.endsWith(TRIAL_NOTE)) return text.slice(0, -TRIAL_NOTE.length);
  const note = text.lastIndexOf(RECURRENCE_NOTE_PREFIX);
  return note === -1 ? text : text.slice(0, note);
}

/** An image part of user input content, as pi-ai's user message holds it: its type, and its bytes as base64. */
const partImage = (value: unknown): ImagePart | undefined =>
  isRecord(value) &&
  value.type === "image" &&
  typeof value.data === "string" &&
  typeof value.mimeType === "string"
    ? { type: value.mimeType, data: value.data }
    : undefined;

/** Display text of user input content: a string or text/image parts. */
export function userInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      // An image drawn from its bytes needs no placeholder; one without them is only named.
      if (part.type === "image") return partImage(part) === undefined ? "[Image]" : "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** The images of user input content, as the transcript and the composer draw them. */
function userInputImages(content: unknown): ImagePart[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const image = partImage(part);
    return image === undefined ? [] : [image];
  });
}

/**
 * A voice note a person records in the app: the recording goes to the Worker over HTTP (a socket frame is no file
 * host), Workers AI transcribes it, and the bot receives the transcript as the person's message, with the recording
 * kept on the workspace's computer. Five minutes is a message, not a meeting; the bytes bound holds five minutes of
 * any codec a browser or phone records speech in (Opus near 32 kb/s, AAC near 64 kb/s) with room to spare.
 */
export const MAX_VOICE_SECONDS = 300;
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;
/** The containers a recorder writes: WebM or Ogg (Opus) on the web, MP4 (AAC) on Apple and Android, and plain WAV. */
export const VOICE_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/wav",
] as const;
export type VoiceType = (typeof VOICE_TYPES)[number];

/** The media type of a recording, without its parameters (`audio/webm;codecs=opus` is `audio/webm`), or undefined. */
export function voiceType(contentType: string | null | undefined): VoiceType | undefined {
  const bare = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return VOICE_TYPES.find((type) => type === bare);
}

/** Why a voice note cannot be sent, in a person's words: the server's refusal is the one the app shows. */
export const VOICE_REFUSALS = {
  type: "That recording is not audio the transcriber takes.",
  size: `A voice note can be at most ${MAX_VOICE_BYTES / (1024 * 1024)} MB.`,
  length: `A voice note can be at most ${MAX_VOICE_SECONDS / 60} minutes long.`,
  empty: "That recording is empty.",
  unavailable: "Voice notes are not set up for this workspace.",
  failed: "The voice note could not be transcribed. Try again, or type the message.",
} as const;

/** A voice note's length as the transcript shows it: 0:42, 4:05. */
export const voiceLength = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/** What a person's message keeps of the voice note it was: its length, and where the recording is on the computer. */
export interface VoiceNote {
  readonly seconds: number;
  readonly path: string;
}

/** The embedded page a message came from: the person sent what the page wrote (src/pages.ts, `admitPageMessage`). */
export interface FromPage {
  readonly id: string;
  readonly title: string;
}

/** The person's original message, separate from the worker-only instructions in model context. */
export const PERSON_INPUT_KIND = "app.person-input";
/** The model input for a request already recorded in the transcript. */
export const WORKER_INPUT_KIND = "app.worker-input";
export const WORK_ITEM_FAILURE_KIND = "app.work-item-failure";
export function personInput(entry: { readonly kind: string; readonly data?: unknown } | undefined):
  | {
      author: string;
      text: string;
      images: PromptImage[];
      at?: number;
      voice?: VoiceNote;
      page?: FromPage;
    }
  | undefined {
  if (
    entry?.kind !== PERSON_INPUT_KIND ||
    !isRecord(entry.data) ||
    typeof entry.data.author !== "string" ||
    typeof entry.data.text !== "string"
  )
    return undefined;
  return {
    author: entry.data.author,
    text: entry.data.text,
    // The entry is stored history: an image it holds that no longer checks is dropped from the display, not thrown.
    images: storedPromptImages(entry.data.images),
    ...(typeof entry.data.at === "number" ? { at: entry.data.at } : {}),
    ...(isRecord(entry.data.voice) &&
    typeof entry.data.voice.seconds === "number" &&
    typeof entry.data.voice.path === "string"
      ? { voice: { seconds: entry.data.voice.seconds, path: entry.data.voice.path } }
      : {}),
    ...(isRecord(entry.data.page) &&
    typeof entry.data.page.id === "string" &&
    typeof entry.data.page.title === "string"
      ? { page: { id: entry.data.page.id, title: entry.data.page.title } }
      : {}),
  };
}

/**
 * A bot's words for a person, in its own name: an answer a member bot posted in a group (src/group.ts), or a reply a bot
 * sent in its own chat (src/reply.ts). A passive entry of the transcript the person reads.
 */
export const BOT_POST_KIND = "app.bot-post";

/** The tool a bot speaks to a person with (src/reply.ts). */
export const REPLY_TOOL_NAME = "reply";

/** Whether an entry is a reply its own conversation's bot sent: a post whose sender is the conversation itself. */
export const isOwnReply = (entry: {
  readonly kind: string;
  readonly data?: unknown;
  readonly conversationId: number;
}): boolean => botPost(entry)?.from === entry.conversationId;

export type BotPost = {
  readonly from: number;
  readonly name: string;
  readonly picture: BotPicture;
  readonly text: string;
  readonly at: number;
};

export function botPost(
  entry: { readonly kind: string; readonly data?: unknown } | undefined,
): BotPost | undefined {
  if (entry?.kind !== BOT_POST_KIND || !isRecord(entry.data)) return undefined;
  const { from, name, picture, text, at } = entry.data;
  if (
    typeof from !== "number" ||
    typeof name !== "string" ||
    !isBotPicture(picture) ||
    typeof text !== "string" ||
    typeof at !== "number"
  )
    return undefined;
  return { from, name, picture, text, at };
}

/**
 * A group's message as a member bot reads it (src/group.ts): its input in the bot's own conversation, which starts the
 * bot's turn for the group. The person reads the group, so the bot's own chat shows neither it nor that turn.
 */
export const GROUP_RELAY_KIND = "app.group-relay";

/**
 * Whether an entry opens a turn, and whose: `"group"` for a group's message to a member bot, `"chat"` for an input
 * that asks the bot to answer in its own chat (a person's message, a scheduled instruction, a handoff), and `undefined`
 * for what goes on inside a turn: an answer, a tool's result, a compaction's summary, the host's lines and its nudge
 * after an empty answer. A group's message stored before it had a kind of its own is told by its first line.
 */
export function turnOpener(entry: {
  readonly kind: string;
  readonly data?: unknown;
  readonly model?: readonly unknown[];
}): "group" | "chat" | undefined {
  if (entry.kind === GROUP_RELAY_KIND) return "group";
  const person = personInput(entry);
  if (person !== undefined) return person.author === "" ? undefined : "chat";
  if (entry.kind !== UserEntry.kind) return undefined;
  const first = entry.model?.[0];
  if (!isRecord(first) || first.role !== "user") return undefined;
  const text =
    typeof first.content === "string"
      ? first.content
      : Array.isArray(first.content)
        ? first.content
            .map((part: unknown) =>
              isRecord(part) && typeof part.text === "string" ? part.text : "",
            )
            .join("")
        : "";
  if (text === EMPTY_ANSWER_NUDGE) return undefined;
  return LEGACY_GROUP_RELAY.test(text) ? "group" : "chat";
}

/** A group's message as a member read it before it had a kind of its own: its first line (src/group.ts `header`). */
const LEGACY_GROUP_RELAY = /^\[group [^\n]* · id \d+ · hop \d+\] /u;

/**
 * Tools whose result carries a card only the person acts on: the browser handed to them, and a trigger's key. A bot
 * that calls one in a turn it takes for a group shows the card in its own chat, where the person can reach it.
 */
export const PERSON_CARD_TOOLS: readonly string[] = [
  "browser_take_over",
  "create_trigger",
  "request_app",
];

/**
 * A quiet machine line a work item's worker conversation carries: what one of the main agent's controls did to the
 * item, such as putting it on hold. A passive entry, so it starts nothing and enters no model context.
 */
export const WORK_ITEM_NOTE_KIND = "app.work-item-note";
export function workItemNote(entry: {
  readonly kind: string;
  readonly data?: unknown;
}): { text: string; at: number } | undefined {
  if (
    entry.kind !== WORK_ITEM_NOTE_KIND ||
    !isRecord(entry.data) ||
    typeof entry.data.text !== "string" ||
    typeof entry.data.at !== "number"
  )
    return undefined;
  return { text: entry.data.text, at: entry.data.at };
}

/**
 * A person's answer to an approval card, kept in the conversation of the call it answered (src/approvals.ts
 * `decideApproval`): the transcript keeps it as a quiet line, Allowed or Denied, with what was decided. A passive entry,
 * so it starts nothing and enters no model context, which reads the call's own result.
 */
export const APPROVAL_DECIDED_KIND = "app.approval-decided";
export type ApprovalDecided = {
  readonly decision: "allowed" | "denied";
  /** The card's sentence: what was decided. */
  readonly title: string;
  readonly at: number;
};
export function approvalDecided(entry: {
  readonly kind: string;
  readonly data?: unknown;
}): ApprovalDecided | undefined {
  if (
    entry.kind !== APPROVAL_DECIDED_KIND ||
    !isRecord(entry.data) ||
    (entry.data.decision !== "allowed" && entry.data.decision !== "denied") ||
    typeof entry.data.title !== "string" ||
    typeof entry.data.at !== "number"
  )
    return undefined;
  return { decision: entry.data.decision, title: entry.data.title, at: entry.data.at };
}

export function workItemFailure(entry: {
  readonly kind: string;
  readonly data?: unknown;
}): { message: string; error?: string; at: number } | undefined {
  if (
    entry.kind !== WORK_ITEM_FAILURE_KIND ||
    !isRecord(entry.data) ||
    typeof entry.data.message !== "string" ||
    typeof entry.data.at !== "number"
  )
    return undefined;
  return {
    message: entry.data.message,
    ...(typeof entry.data.error === "string" ? { error: entry.data.error } : {}),
    at: entry.data.at,
  };
}

/** A user input waiting in a conversation's inbox for the current turn to finish. */
export interface QueuedInput {
  readonly submissionId: number;
  readonly mode: "steer" | "followUp";
  readonly text: string;
  readonly images: readonly ImagePart[];
}

/** Queued user inputs of a conversation's `pi.inbox` document; passive writes are not user messages. */
export function queuedInputs(inbox: Readonly<InboxState> | undefined): QueuedInput[] {
  const items: QueuedInput[] = [];
  for (const item of inbox?.items ?? []) {
    // A group's message to a member bot is the group's: the bot's own chat does not show it waiting either.
    if (
      item.mode === "write" ||
      item.entry?.kind === WORKER_INPUT_KIND ||
      item.entry?.kind === GROUP_RELAY_KIND
    )
      continue;
    const person = personInput(item.entry);
    const content =
      person === undefined
        ? item.content
        : promptContent(`[${person.author}]\n${person.text}`, person.images);
    items.push({
      submissionId: item.id,
      mode: item.mode,
      text: userInputText(content),
      images: userInputImages(content),
    });
  }
  return items;
}

/**
 * One of the session's conversations: the main one, a bot a person started, or one a task owns (a subagent or a
 * search, or a retired work item or its triage, kept as history). `owner` is set for the owned ones, and `title` for a chat
 * the agent named after its first message.
 */
export interface ConversationSummary {
  readonly id: number;
  readonly owner?: {
    readonly conversationId: number;
  };
  readonly title?: string;
  /** A chat the person archived: it leaves the active list for a folded section of its own. */
  readonly archived?: true;
  /** When the person pinned a chat, in Unix milliseconds: pinned chats sort above the rest, in this order. */
  readonly pinnedAt?: number;
  /** A bot's picture: present on every chat a person keeps that is a bot. */
  readonly picture?: BotPicture;
  /** A bot's label: its role in a few words, which the person gave it; absent while it has none. */
  readonly label?: string;
  /** A group chat's bots, by conversation id: present only on a group. */
  readonly members?: readonly number[];
  /**
   * One line of the last thing the conversation's bot said, as plain text (src/said.ts): what its row shows under its
   * name. Absent while it has said nothing, and on a conversation no row shows.
   */
  readonly said?: string;
}

/** What a person asked for one of their bots, as the app sends it: one of the verbs on a chat of their own. */
export type ChatManageAction =
  | { readonly kind: "rename"; readonly title: string }
  | { readonly kind: "picture"; readonly picture: BotPicture }
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "archive"; readonly archived: boolean }
  | { readonly kind: "pin"; readonly pinned: boolean }
  | { readonly kind: "delete" };

/**
 * Whether a conversation belongs to the session by its record alone: the main one, or one a task owns. A chat a
 * person started is the session's too, which its record cannot say; see `chat` in src/person-chat.ts.
 */
export const inSession = ({
  id,
  owner,
}: {
  readonly id: number;
  readonly owner?: unknown;
}): boolean => id === ROOT_CONVERSATION_ID || owner !== undefined;

/** An instruction the session will deliver to itself later: one a person may want to see or cancel. */
export interface ScheduledSummary {
  /** The schedule's id, as the `schedule` tool reports it. */
  readonly id: string;
  /** The instruction, shortened to a line. */
  readonly title: string;
  /** The bot it runs in: the conversation it is delivered to. Absent from an older Worker. */
  readonly conversationId?: number;
  /** The whole instruction, as its bot reads it at each run. Absent from an older Worker. */
  readonly instruction?: string;
  /** When it is delivered next, in Unix milliseconds. */
  readonly nextAt: number;
  /** For a recurring instruction: its cadence, such as `day` or `2 weeks`, or for one on chosen days `weekday`. */
  readonly every?: string;
  /** For a routine on chosen days of the week: those days, Monday first. */
  readonly days?: readonly Weekday[];
  /** With `days`: the wall-clock time it runs at in its own timezone, such as `08:00`. */
  readonly time?: string;
  /** With `days`: its IANA timezone, which `time` is read in. */
  readonly timezone?: string;
  /** A person or the agent paused it: it does not run until resumed. */
  readonly paused?: true;
  /**
   * The routine it is an occurrence of: the id its first occurrence had, which every later occurrence keeps, while the
   * occurrence's own `id` changes each run. A one-off is its own routine.
   */
  readonly routine: string;
  /** A recurring instruction's most recent runs, newest first; absent while it has not run. */
  readonly runs?: readonly ScheduledRun[];
}

/** How a scheduled instruction's run went: one a person can read back in Activity. */
export type ScheduledRunOutcome = "running" | "succeeded" | "failed";

/** One run of a routine, as its run history shows it. */
export interface ScheduledRun {
  /** The id of the occurrence that ran. */
  readonly id: string;
  /** When it started (while running) or ended, in Unix milliseconds. */
  readonly at: number;
  readonly outcome: ScheduledRunOutcome;
  /** Why a failed run failed, in the engine's words. */
  readonly reason?: string;
}

/** How many runs a routine's history keeps: its most recent, as Grok Bot keeps 20 run records for each routine. */
export const MAX_SCHEDULED_RUNS = 20;
/** The week's model spend against the workspace's weekly pool, as the app shows it. */
export interface SpendSummary {
  /** What the week has spent, in US dollars. */
  readonly usedUsd: number;
  /** The workspace's weekly pool, in US dollars; absent while none is set. */
  readonly poolUsd?: number;
  /** When the pool resets: the next Monday at 00:00 UTC, in Unix milliseconds. */
  readonly resetAt: number;
}

/**
 * One row of the Library: a page or a file a bot made, with the bot that made it and when. `open` and `shared` are
 * paths on the app's origin: `open` needs the person's sign-in, `shared` is the public link while they share it.
 */
export interface LibraryItemSummary {
  readonly id: string;
  readonly kind: "page" | "file";
  readonly title: string;
  readonly conversationId: number;
  /** The bot's name, as its chat is named. */
  readonly bot: string;
  /** When it was first published and last published, in Unix milliseconds. */
  readonly at: number;
  readonly updatedAt: number;
  readonly open: string;
  readonly shared?: string;
  /** A page its bot shows inside its message, where the page may propose a message to the bot. */
  readonly embed?: true;
  /** The snapshot it serves: a later publish has a larger one, so a frame showing an older one draws it again. */
  readonly version: number;
}

/** What a person does to a Library item: share it by link, stop sharing it, or remove it. */
export const LIBRARY_ACTIONS = ["share", "unshare", "remove"] as const;
export type LibraryAction = (typeof LIBRARY_ACTIONS)[number];

/** The longest item id `library.manage` takes. */
export const MAX_LIBRARY_ID_CHARACTERS = 100;
/**
 * A Secure Form a bot asked the person to fill (src/vault.ts): what it asks for and why, never a value. The app shows
 * it beside the bot's conversation and posts the answer over HTTPS, never over the session's socket, so a value
 * cannot enter a transcript.
 */
export interface SecureFormSummary {
  readonly id: string;
  /** A login for a site, or an API key for a host. */
  readonly kind: "login" | "secret";
  readonly conversationId: number;
  readonly label: string;
  readonly reason: string;
  /** The site the login is for, or the host the key signs. */
  readonly host: string;
  readonly askedAt: number;
}

/** The longest term `session.search` takes. */
export const MAX_SEARCH_TERM_CHARACTERS = 200;

/** The longest schedule id `schedule.cancel`, `schedule.pause` and `schedule.resume` take. */
export const MAX_SCHEDULE_ID_CHARACTERS = 200;

/** One message that contains the searched term, with the text around it. */
export interface SearchMatch {
  readonly conversationId: number;
  readonly entryId: number;
  readonly role: "user" | "assistant";
  /** For a person's message: the name they wrote under. A message the host wrote for the agent has none. */
  readonly author?: string;
  readonly snippet: string;
  /** When the message was written, in Unix milliseconds; 0 when it carries no time. */
  readonly at: number;
}

/** What a client may report about its own failure, and how long each part may be. */
export const CLIENT_REPORT_KINDS = ["error", "hidden-transcript"] as const;
export type ClientReportKind = (typeof CLIENT_REPORT_KINDS)[number];
export const MAX_CLIENT_REPORT = { message: 500, detail: 4000, build: 80, route: 200 } as const;

export type ClientCommand =
  | {
      /**
       * The client tells of a failure of its own, so that it is in the Worker's log: an uncaught error, or a loaded
       * conversation whose transcript stayed hidden. It asks for nothing and gets no answer.
       */
      readonly type: "client.report";
      readonly kind: ClientReportKind;
      readonly message: string;
      readonly detail: string;
      /** The build the client runs, as its build named it. */
      readonly build: string;
      /** Where in the app it happened: the location's path. */
      readonly route: string;
    }
  | {
      readonly type: "presence.typing";
      readonly conversationId: number;
      readonly typing: boolean;
    }
  | {
      readonly type: "conversation.open";
      readonly requestId: string;
      readonly conversationId: number;
      /** Inclusive start of a resumed watch; omitted by clients without a held transcript. */
      readonly fromEntryId?: number;
    }
  | {
      /**
       * A bot of the person's own: a fresh transcript, no work item behind it, with the name and picture they gave it.
       * Without a name the agent names it after its first message; without a picture it gets one of its own.
       */
      readonly type: "conversation.create";
      readonly requestId: string;
      readonly name?: string;
      readonly picture?: BotPicture;
      /** A group chat of these bots instead of a bot: two to six of them, by conversation id. */
      readonly members?: readonly number[];
    }
  | {
      /**
       * A person manages a chat of their own: renames it, archives it, pins it, or removes it for good. Only a chat
       * they started answers: the main chat, a work item's conversation and a fork belong to the session, the item and
       * the task that owns them.
       */
      readonly type: "conversation.manage";
      readonly requestId: string;
      readonly conversationId: number;
      readonly action: ChatManageAction;
    }
  | {
      /** A page of a conversation's transcript, for entries outside the view's window. */
      readonly type: "conversation.entries";
      readonly requestId: string;
      readonly conversationId: number;
      readonly minEntryId?: number;
      readonly maxEntryId?: number;
      readonly order: "ascending" | "descending";
      readonly limit: number;
    }
  | {
      readonly type: "prompt.submit";
      readonly requestId: string;
      readonly conversationId: number;
      /** The person's words; empty is allowed when the message carries an image. */
      readonly content: string;
      /** The images attached to the message, in the order they were attached. */
      readonly images?: readonly PromptImage[];
      /**
       * The embedded Library page whose words these are: the person sent what the page proposed. It goes to the bot
       * that made the page, whatever conversation the command names, and carries no image.
       */
      readonly page?: string;
    }
  | {
      /**
       * A person forks one of a conversation's messages: a work item's message opens a work item of its own, and a
       * message of any other conversation opens a conversation of its own, both carrying the history up to the
       * message. `direction` is what to do differently; without it the caller starts nothing, so it is required.
       */
      readonly type: "fork.submit";
      readonly requestId: string;
      readonly conversationId: number;
      /** The message's id in the conversation, as the transcript shows it. */
      readonly entryId: number;
      /** What the new try should do differently, in the person's words. */
      readonly direction: string;
    }
  | {
      /** Search the main chat's and the bots' messages for `term`, ignoring case. */
      readonly type: "session.search";
      readonly requestId: string;
      readonly term: string;
    }
  | {
      /**
       * Cancel, pause or resume one scheduled instruction of the session, by the id the Activity list shows. A paused
       * instruction does not run until resumed; a recurring one resumes at its next occurrence after now.
       */
      readonly type: "schedule.cancel" | "schedule.pause" | "schedule.resume";
      readonly requestId: string;
      readonly scheduleId: string;
    }
  | {
      /** Run the current instruction once now, by its routine's stable ID. */
      readonly type: "schedule.test";
      readonly requestId: string;
      readonly scheduleId: string;
    }
  | {
      /** A person shares a Library item by link, stops sharing it (its link stops working), or removes it. */
      readonly type: "library.manage";
      readonly requestId: string;
      readonly itemId: string;
      readonly action: LibraryAction;
    }
  | {
      /**
       * The grant an embedded page is framed from, asked over the app's own signed-in connection: a native app has no
       * Cloudflare Access cookie for `/api/pages/<id>`, and a frame carries no device token.
       */
      readonly type: "library.grant";
      readonly requestId: string;
      readonly itemId: string;
    }
  | {
      /**
       * What the person is writing, where a reload or another device will find it. Sent while they type, debounced by
       * the client; the empty draft is a save like any other, and `draft.clear` is the one that removes it.
       */
      readonly type: "draft.save";
      readonly requestId: string;
      readonly draft: Draft;
    }
  | {
      /** The person's draft is gone: they sent it, or emptied the composer. */
      readonly type: "draft.clear";
      readonly requestId: string;
      readonly conversationId?: number;
    }
  | {
      /**
       * A person answers a call parked at the approvals gate, by its task id: Allow once, Always allow (which saves an
       * Allow rule), or Deny. `body` is their edit of the card's message, sent instead of the model's.
       */
      readonly type: "approval.decide";
      readonly requestId: string;
      readonly taskId: number;
      readonly decision: "allow" | "always" | "deny";
      readonly body?: string;
    }
  | {
      /**
       * A person reads the workspace's Auto Review rules, or changes them, from the app. A change that lets more run
       * without asking (an Allow rule, a removal, Auto Review off) is refused with code `confirm` unless `confirmed`
       * says the person confirmed it, as the chat tool's change asks first.
       */
      readonly type: "approval.rules";
      readonly requestId: string;
      readonly change?: ApprovalRulesChange;
      readonly confirmed?: true;
    };
export type ClientCommandType = Exclude<ClientCommand["type"], "presence.typing" | "client.report">;

type EntriesPage = { readonly items: readonly EntryRecord[]; readonly next?: Cursor };
type CommandReceipt = {
  readonly type: "command.result";
  readonly requestId: string;
  readonly ok: true;
  readonly conversationId?: number;
  readonly submissionId?: number;
};

export type CommandResult =
  | (CommandReceipt &
      (
        | { readonly command: "conversation.entries"; readonly page: EntriesPage }
        | {
            readonly command: "session.search";
            readonly matches: readonly SearchMatch[];
            readonly truncated?: boolean;
          }
        | { readonly command: "approval.rules"; readonly rules: ApprovalRulesSummary }
        | {
            readonly command: "library.grant";
            /** The page's path on the public pages route, good for a few hours. */
            readonly grant: string;
          }
        | {
            readonly command: Exclude<
              ClientCommandType,
              "conversation.entries" | "session.search" | "approval.rules" | "library.grant"
            >;
          }
      ))
  | {
      readonly type: "command.result";
      readonly command: ClientCommandType;
      readonly requestId: string;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
      };
    };

export type ServerEvent =
  | {
      readonly type: "session.snapshot";
      readonly session: {
        readonly conversations: readonly ConversationSummary[];
        /** Chosen primary bot, omitted while Main has that role. */
        readonly primaryBot?: number;
        /** Changes only when the repository workspace is reset. */
        readonly resetId?: string;
        readonly activity?: ActivityGraph;
        /** Absent while nothing is scheduled. */
        readonly scheduled?: readonly ScheduledSummary[];
        /** The week's spend against the workspace's weekly pool; absent while the workspace has no pool. */
        readonly spend?: SpendSummary;
        /** What the bots made, newest first; absent while the Library is empty. */
        readonly library?: readonly LibraryItemSummary[];
        /** The Secure Forms waiting for a person; absent while none waits. */
        readonly forms?: readonly SecureFormSummary[];
        /**
         * The commit the session's own code runs, its version's tag. A deploy can leave a working session on its old
         * code for a while, so this, not `/api/sessions`'s `version` (the Worker's), says what the session runs. Absent
         * for a build without a tag.
         */
        readonly version?: string;
        /** The workspace's settings a person set; absent while there are none. */
        readonly config?: {
          /** The keys it sets. */
          readonly keys: readonly string[];
          /** Who set it. */
          readonly by: string;
          /** When, in Unix milliseconds. */
          readonly at: number;
        };
        /** What this person was writing last; absent while they have written nothing, or sent it. */
        readonly draft?: Draft;
      };
    }
  | {
      /** The session's scheduled instructions, each with its recent runs, after one was added, run, paused or cancelled. */
      readonly type: "session.scheduled";
      readonly scheduled: readonly ScheduledSummary[];
    }
  | {
      /** The week's spend after a costed answer, or after a person changed the workspace's pool. */
      readonly type: "session.spend";
      readonly spend: SpendSummary;
    }
  | {
      /** The Library after a bot published to it or a person changed it. */
      readonly type: "session.library";
      readonly library: readonly LibraryItemSummary[];
    }
  | {
      /** The Secure Forms waiting for a person, after one was asked for, answered or withdrawn. */
      readonly type: "session.forms";
      readonly forms: readonly SecureFormSummary[];
    }
  | {
      readonly type: "conversation.created";
      readonly conversation: ConversationSummary;
    }
  | {
      readonly type: "session.activity";
      readonly activity: ActivityGraph;
    }
  | {
      /** The conversation's view, as a watch starts: a window over its transcript and its built-in documents. */
      readonly type: "conversation.view";
      readonly conversationId: number;
      readonly view: ConversationView;
    }
  | {
      /** Changes to the view sent last, as Chord operations. */
      readonly type: "conversation.ops";
      readonly conversationId: number;
      readonly ops: readonly Op[];
    }
  | {
      readonly type: "presence.typing";
      readonly conversationId: number;
      readonly usernames: readonly string[];
    }
  | CommandResult
  | {
      readonly type: "error";
      readonly error: {
        readonly code: string;
        readonly message: string;
      };
    };

export class InvalidClientCommand extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireRequestId = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REQUEST_ID_CHARACTERS) {
    throw new InvalidClientCommand(
      `requestId must be a non-empty string of at most ${MAX_REQUEST_ID_CHARACTERS} characters`,
    );
  }
  return value;
};

const requireId = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidClientCommand(`${name} must be a positive integer`);
  }
  return value;
};

const optionalId = (value: unknown, name: string): number | undefined =>
  value === undefined ? undefined : requireId(value, name);

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The bytes `data` carries in base64, or NaN when it is not base64. */
const imageByteLength = (data: string): number => {
  if (data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) return Number.NaN;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
};

/**
 * The images of a `prompt.submit`, refused one by one in plain words: a type outside the allow list, bytes that are not
 * base64, an image over its own limit, a message holding more than its own, or bytes that are not the image they claim
 * to be. An image whose bytes are another type the model takes is relabelled to that type, and the relabelled image is
 * what the message stores, so it is converted once and never again. The app checks the same bounds before it sends, so
 * this refusal is what another client meets.
 */
function parsePromptImages(value: unknown): PromptImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new InvalidClientCommand("images must be a list");
  if (value.length > MAX_IMAGES_PER_MESSAGE) throw new InvalidClientCommand(IMAGE_REFUSALS.count);
  const given: { readonly type: ImageType; readonly data: string }[] = [];
  let total = 0;
  for (const image of value) {
    if (!isRecord(image) || typeof image.type !== "string") {
      throw new InvalidClientCommand(IMAGE_REFUSALS.type);
    }
    if (!(MODEL_IMAGE_TYPES as readonly string[]).includes(image.type)) {
      throw new InvalidClientCommand(IMAGE_REFUSALS.type);
    }
    if (typeof image.data !== "string") throw new InvalidClientCommand(IMAGE_REFUSALS.type);
    const bytes = imageByteLength(image.data);
    if (Number.isNaN(bytes)) throw new InvalidClientCommand(IMAGE_REFUSALS.type);
    if (bytes > MAX_IMAGE_BYTES) throw new InvalidClientCommand(IMAGE_REFUSALS.size);
    total += bytes;
    if (total > MAX_MESSAGE_IMAGE_BYTES) throw new InvalidClientCommand(IMAGE_REFUSALS.total);
    given.push({ type: image.type as ImageType, data: image.data });
  }
  // The bounds above decide first, so a message too large for its row is refused as that, whatever its images hold.
  return given.map((image) => {
    const checked = checkPromptImage(image);
    if (!checked.ok) throw new InvalidClientCommand(IMAGE_PROBLEMS[checked.problem].refusal);
    return { type: checked.type, data: checked.data };
  });
}

/**
 * A draft a client saves: its text, the quote it answers and the conversation it belongs to, within the bounds a
 * message has, plus the images it attached by reference. Nothing here reads the files: the app that attached them owns
 * them, and a draft whose file has gone restores without it.
 */
function requireDraft(value: unknown): Draft {
  if (!isRecord(value)) throw new InvalidClientCommand("draft must be an object");
  const words = (name: string): string => {
    const part = value[name];
    if (part === undefined) return "";
    if (typeof part !== "string") throw new InvalidClientCommand(`draft.${name} must be a string`);
    return part.slice(0, MAX_PROMPT_CHARACTERS);
  };
  const conversationId = value.conversationId === undefined ? 0 : value.conversationId;
  if (
    typeof conversationId !== "number" ||
    !Number.isSafeInteger(conversationId) ||
    conversationId < 0
  ) {
    throw new InvalidClientCommand("draft.conversationId must be a conversation id");
  }
  const images = value.images === undefined ? [] : value.images;
  if (!Array.isArray(images)) throw new InvalidClientCommand("draft.images must be a list");
  if (images.length > MAX_IMAGES_PER_MESSAGE) throw new InvalidClientCommand(IMAGE_REFUSALS.count);
  const kept: DraftImage[] = [];
  for (const image of images) {
    if (
      !isRecord(image) ||
      typeof image.path !== "string" ||
      image.path === "" ||
      typeof image.type !== "string" ||
      typeof image.name !== "string" ||
      typeof image.bytes !== "number"
    ) {
      throw new InvalidClientCommand("draft.images must name their files");
    }
    kept.push({ path: image.path, type: image.type, name: image.name, bytes: image.bytes });
  }
  return {
    text: words("text"),
    quoteAuthor: words("quoteAuthor"),
    quoteText: words("quoteText"),
    conversationId,
    images: kept,
  };
}

/**
 * The images of an entry already stored, for display: an image that no longer checks is left out rather than thrown, and
 * one whose bytes are another type the model takes is shown as what it is.
 */
function storedPromptImages(value: unknown): PromptImage[] {
  if (!Array.isArray(value)) return [];
  const images: PromptImage[] = [];
  for (const image of value.slice(0, MAX_IMAGES_PER_MESSAGE)) {
    if (!isRecord(image) || typeof image.type !== "string" || typeof image.data !== "string") {
      continue;
    }
    const checked = checkPromptImage({ type: image.type, data: image.data });
    if (checked.ok) images.push({ type: checked.type, data: checked.data });
  }
  return images;
}

/**
 * What the model receives of a person's message: their words as text, then their images. An image alone is a message:
 * the text part still names who wrote it. An image the model cannot read is not sent: its place carries a note saying
 * so and why, so a stored image an earlier version accepted never fails a run and the model is never told it saw one.
 */
export function promptContent(
  text: string,
  images: readonly PromptImage[] = [],
): string | ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] {
  if (images.length === 0) return text;
  const parts = images.map((image) => {
    const checked = checkPromptImage(image);
    return checked.ok
      ? { type: "image" as const, data: checked.data, mimeType: checked.type }
      : { type: "text" as const, text: imageDroppedNote(IMAGE_PROBLEMS[checked.problem].note) };
  });
  if (text === "") return parts.length === 1 && parts[0]!.type === "text" ? parts[0]!.text : parts;
  return [{ type: "text" as const, text }, ...parts];
}

/** An entry bound: an exclusive bound turned inclusive can be 0. */
const optionalCommandId = (value: unknown, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidClientCommand(`${name} must be a non-negative integer`);
  }
  return value;
};

const commandTypes = new Set<ClientCommandType>([
  "conversation.open",
  "conversation.create",
  "conversation.manage",
  "conversation.entries",
  "prompt.submit",
  "fork.submit",
  "session.search",
  "schedule.cancel",
  "schedule.pause",
  "schedule.resume",
  "schedule.test",
  "library.manage",
  "library.grant",
  "draft.save",
  "draft.clear",
  "approval.decide",
  "approval.rules",
]);

const requireCommandType = (value: unknown): ClientCommandType => {
  if (typeof value !== "string" || !commandTypes.has(value as ClientCommandType)) {
    throw new Error("Command result command is invalid");
  }
  return value as ClientCommandType;
};

const requireError = (value: unknown): { readonly code: string; readonly message: string } => {
  if (!isRecord(value) || typeof value.code !== "string" || typeof value.message !== "string") {
    throw new Error("Server error payload is invalid");
  }
  return { code: value.code, message: value.message };
};

const TASK_OUTCOMES = new Set(["completed", "failed", "aborted", "orphaned", "faulted"]);
const BLOCKED_REASONS = new Set<BlockedReason>([
  "missing_task",
  "task_too_old",
  "migration_failed",
]);

const optionalBlockedReason = (value: unknown): BlockedReason | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !BLOCKED_REASONS.has(value as BlockedReason)) {
    throw new Error("Activity task blocked reason is invalid");
  }
  return value as BlockedReason;
};

const signalDescriptor = (value: unknown): { readonly signal: string; readonly key: string } => {
  if (!isRecord(value) || typeof value.signal !== "string" || typeof value.key !== "string") {
    throw new Error("Activity sleeping task signal is invalid");
  }
  return { signal: value.signal, key: value.key };
};

const taskGraphState = (value: unknown): TaskGraphState => {
  if (!isRecord(value) || typeof value.status !== "string") {
    throw new Error("Activity task state is invalid");
  }
  if (value.status === "pending" || value.status === "running") {
    if (typeof value.phase !== "string") throw new Error("Activity task phase is invalid");
    return { status: value.status, phase: value.phase };
  }
  if (value.status === "sleeping") {
    // pi-durable 1.6.0: a sleep wakes at `until`, on one of `signals`, or both; a gate parked on a signal has no time.
    const { until, signals } = value;
    if (
      typeof value.phase !== "string" ||
      (until !== undefined && !Number.isFinite(until)) ||
      (signals !== undefined && !Array.isArray(signals)) ||
      (until === undefined && signals === undefined)
    ) {
      throw new Error("Activity sleeping task state is invalid");
    }
    return {
      status: value.status,
      phase: value.phase,
      ...(until === undefined ? {} : { until: until as number }),
      ...(signals === undefined ? {} : { signals: (signals as unknown[]).map(signalDescriptor) }),
    };
  }
  if (value.status === "waiting") {
    if (
      typeof value.phase !== "string" ||
      !Array.isArray(value.on) ||
      (value.policy !== "failFast" && value.policy !== "allSettled" && value.policy !== "any")
    ) {
      throw new Error("Activity waiting task state is invalid");
    }
    return {
      status: value.status,
      phase: value.phase,
      on: value.on.map((id) => requireId(id, "activity.task.state.on")) as unknown as Extract<
        TaskGraphState,
        { status: "waiting" }
      >["on"],
      policy: value.policy,
    };
  }
  if (value.status === "completing") {
    if (typeof value.outcome !== "string" || !TASK_OUTCOMES.has(value.outcome)) {
      throw new Error("Activity completing task outcome is invalid");
    }
    return {
      status: value.status,
      outcome: value.outcome as Extract<TaskGraphState, { status: "completing" }>["outcome"],
    };
  }
  throw new Error("Activity task status is invalid");
};

const APPROVAL_KINDS = new Set<string>([
  "message",
  "action",
  "delete",
  "payment",
  "settings",
  "rule",
  "question",
  "extension",
]);

/**
 * A parked call's card. A card of a kind this client does not know, which a newer server added, reads as no card: the
 * task still shows, and the rest of the snapshot is not refused for it.
 */
const approvalCard = (value: unknown): ApprovalCard | undefined => {
  const invalid = () => new Error("Activity task approval is invalid");
  if (isRecord(value) && typeof value.kind === "string" && !APPROVAL_KINDS.has(value.kind))
    return undefined;
  if (
    !isRecord(value) ||
    typeof value.kind !== "string" ||
    typeof value.action !== "string" ||
    typeof value.title !== "string" ||
    typeof value.tool !== "string" ||
    typeof value.offerAlways !== "boolean" ||
    !Array.isArray(value.inputs) ||
    (value.target !== undefined && typeof value.target !== "string") ||
    (value.expiresAt !== undefined && !Number.isFinite(value.expiresAt)) ||
    (value.askedAt !== undefined && !Number.isFinite(value.askedAt))
  ) {
    throw invalid();
  }
  const inputs = value.inputs.map((input) => {
    if (!isRecord(input) || typeof input.label !== "string" || typeof input.value !== "string")
      throw invalid();
    return { label: input.label, value: input.value };
  });
  const body = value.body;
  if (
    body !== undefined &&
    (!isRecord(body) ||
      typeof body.field !== "string" ||
      typeof body.label !== "string" ||
      typeof body.text !== "string")
  ) {
    throw invalid();
  }
  const code = value.code;
  if (
    code !== undefined &&
    (!isRecord(code) || typeof code.text !== "string" || typeof code.diff !== "boolean")
  ) {
    throw invalid();
  }
  return {
    kind: value.kind as ApprovalKind,
    action: value.action,
    ...(value.target === undefined ? {} : { target: value.target as string }),
    title: value.title,
    inputs,
    ...(body === undefined
      ? {}
      : {
          body: {
            field: (body as { field: string }).field,
            label: (body as { label: string }).label,
            text: (body as { text: string }).text,
          },
        }),
    ...(code === undefined
      ? {}
      : {
          code: { text: (code as { text: string }).text, diff: (code as { diff: boolean }).diff },
        }),
    tool: value.tool,
    ...(value.askedAt === undefined ? {} : { askedAt: value.askedAt as number }),
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt as number }),
    offerAlways: value.offerAlways,
  };
};

const parseActivityGraph = (value: unknown): ActivityGraph => {
  if (!isRecord(value) || !isRecord(value.tasks)) throw new Error("Activity graph is invalid");
  const tasks: Record<string, ActivityTask> = {};
  for (const [key, candidate] of Object.entries(value.tasks)) {
    if (
      !isRecord(candidate) ||
      typeof candidate.kind !== "string" ||
      typeof candidate.background !== "boolean" ||
      typeof candidate.abortRequested !== "boolean" ||
      !Array.isArray(candidate.conversations)
    ) {
      throw new Error("Activity task is invalid");
    }
    const id = requireId(candidate.id, "activity.task.id");
    if (key !== String(id)) throw new Error("Activity task key does not match its id");
    const owner = optionalId(candidate.owner, "activity.task.owner");
    const blocked = optionalBlockedReason(candidate.blocked);
    const subject = optionalId(candidate.subject, "activity.task.subject");
    if (candidate.label !== undefined && typeof candidate.label !== "string") {
      throw new Error("Activity task label is invalid");
    }
    const approval =
      candidate.approval === undefined ? undefined : approvalCard(candidate.approval);
    tasks[key] = {
      id: id as TaskGraphNode["id"],
      kind: candidate.kind,
      conversationId: requireId(
        candidate.conversationId,
        "activity.task.conversationId",
      ) as TaskGraphNode["conversationId"],
      ...(owner === undefined ? {} : { owner: owner as NonNullable<TaskGraphNode["owner"]> }),
      background: candidate.background,
      abortRequested: candidate.abortRequested,
      state: taskGraphState(candidate.state),
      ...(blocked === undefined ? {} : { blocked }),
      conversations: candidate.conversations.map((conversationId) =>
        requireId(conversationId, "activity.task.conversations"),
      ) as unknown as TaskGraphNode["conversations"],
      ...(subject === undefined ? {} : { subject }),
      ...(candidate.label === undefined ? {} : { label: candidate.label }),
      ...(approval === undefined ? {} : { approval }),
    };
  }
  return { tasks };
};

const parseConversationSummary = (value: unknown): ConversationSummary => {
  if (!isRecord(value)) throw new Error("Conversation summary is invalid");
  const summary: { -readonly [K in keyof ConversationSummary]: ConversationSummary[K] } = {
    id: requireId(value.id, "conversation.id"),
  };
  if (value.owner !== undefined) {
    if (!isRecord(value.owner)) throw new Error("Conversation owner is invalid");
    summary.owner = {
      conversationId: requireId(value.owner.conversationId, "conversation.owner.conversationId"),
    };
  }
  if (value.title !== undefined) {
    if (typeof value.title !== "string") throw new Error("Conversation title is invalid");
    if (value.title !== "") summary.title = value.title;
  }
  if (value.archived !== undefined) {
    if (typeof value.archived !== "boolean") throw new Error("Conversation archived is invalid");
    if (value.archived) summary.archived = true;
  }
  if (value.pinnedAt !== undefined) {
    if (typeof value.pinnedAt !== "number" || !Number.isFinite(value.pinnedAt))
      throw new Error("Conversation pinnedAt is invalid");
    summary.pinnedAt = value.pinnedAt;
  }
  if (value.picture !== undefined) {
    if (!isBotPicture(value.picture)) throw new Error("Conversation picture is invalid");
    summary.picture = value.picture;
  }
  if (value.label !== undefined) {
    if (typeof value.label !== "string") throw new Error("Conversation label is invalid");
    if (value.label !== "") summary.label = value.label;
  }
  if (value.members !== undefined) {
    if (!Array.isArray(value.members)) throw new Error("Conversation members are invalid");
    summary.members = value.members.map((id) => requireId(id, "conversation.members"));
  }
  if (value.said !== undefined) {
    if (typeof value.said !== "string") throw new Error("Conversation said is invalid");
    if (value.said !== "") summary.said = value.said;
  }
  return summary;
};

const RUN_OUTCOMES: readonly ScheduledRunOutcome[] = ["running", "succeeded", "failed"];

const parseRuns = (value: unknown): ScheduledRun[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Scheduled runs payload is invalid");
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.at !== "number" ||
      !Number.isFinite(item.at) ||
      !RUN_OUTCOMES.includes(item.outcome as ScheduledRunOutcome) ||
      (item.reason !== undefined && typeof item.reason !== "string")
    ) {
      throw new Error("Scheduled run is invalid");
    }
    return {
      id: item.id,
      at: item.at,
      outcome: item.outcome as ScheduledRunOutcome,
      ...(item.reason === undefined ? {} : { reason: item.reason }),
    };
  });
};

const parseLibrary = (value: unknown): LibraryItemSummary[] => {
  if (!Array.isArray(value)) throw new Error("Library payload is invalid");
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      (item.kind !== "page" && item.kind !== "file") ||
      typeof item.title !== "string" ||
      typeof item.conversationId !== "number" ||
      typeof item.bot !== "string" ||
      typeof item.at !== "number" ||
      typeof item.updatedAt !== "number" ||
      typeof item.open !== "string" ||
      (item.shared !== undefined && typeof item.shared !== "string")
    ) {
      throw new Error("Library item is invalid");
    }
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      conversationId: item.conversationId,
      bot: item.bot,
      at: item.at,
      updatedAt: item.updatedAt,
      open: item.open,
      ...(item.shared === undefined ? {} : { shared: item.shared }),
      ...(item.embed === true ? { embed: true as const } : {}),
      // A Worker from before revisions sends none: its pages draw as one revision.
      version: typeof item.version === "number" ? item.version : 0,
    };
  });
};

const parseForms = (value: unknown): SecureFormSummary[] => {
  if (!Array.isArray(value)) throw new Error("Forms payload is invalid");
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      (item.kind !== "login" && item.kind !== "secret") ||
      typeof item.conversationId !== "number" ||
      typeof item.label !== "string" ||
      typeof item.reason !== "string" ||
      typeof item.host !== "string" ||
      typeof item.askedAt !== "number"
    ) {
      throw new Error("Form is invalid");
    }
    return {
      id: item.id,
      kind: item.kind,
      conversationId: item.conversationId,
      label: item.label,
      reason: item.reason,
      host: item.host,
      askedAt: item.askedAt,
    };
  });
};

/** A non-empty list of distinct days of the week. */
export const isWeekdays = (value: unknown): value is Weekday[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  new Set(value).size === value.length &&
  value.every((day) => (WEEKDAYS as readonly unknown[]).includes(day));

const parseScheduled = (value: unknown): ScheduledSummary[] => {
  if (!Array.isArray(value)) throw new Error("Scheduled payload is invalid");
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.title !== "string" ||
      typeof item.nextAt !== "number" ||
      !Number.isFinite(item.nextAt) ||
      (item.every !== undefined && typeof item.every !== "string") ||
      (item.days !== undefined && !isWeekdays(item.days)) ||
      (item.time !== undefined && typeof item.time !== "string") ||
      (item.timezone !== undefined && typeof item.timezone !== "string") ||
      (item.paused !== undefined && item.paused !== true) ||
      (item.routine !== undefined && typeof item.routine !== "string") ||
      (item.conversationId !== undefined &&
        (typeof item.conversationId !== "number" ||
          !Number.isSafeInteger(item.conversationId) ||
          item.conversationId < 1)) ||
      (item.instruction !== undefined && typeof item.instruction !== "string")
    ) {
      throw new Error("Scheduled item is invalid");
    }
    const runs = parseRuns(item.runs);
    return {
      id: item.id,
      title: item.title,
      ...(item.conversationId === undefined ? {} : { conversationId: item.conversationId }),
      ...(item.instruction === undefined ? {} : { instruction: item.instruction }),
      nextAt: item.nextAt,
      ...(item.every === undefined ? {} : { every: item.every }),
      ...(item.days === undefined ? {} : { days: item.days }),
      ...(item.time === undefined ? {} : { time: item.time }),
      ...(item.timezone === undefined ? {} : { timezone: item.timezone }),
      ...(item.paused === true ? { paused: true as const } : {}),
      // An older Worker sent no routine: the occurrence's id is the best it has.
      routine: typeof item.routine === "string" ? item.routine : item.id,
      ...(runs.length === 0 ? {} : { runs }),
    };
  });
};

const finiteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const parseSpend = (value: unknown): SpendSummary => {
  if (
    !isRecord(value) ||
    !finiteNumber(value.usedUsd) ||
    !finiteNumber(value.resetAt) ||
    (value.poolUsd !== undefined && !finiteNumber(value.poolUsd))
  ) {
    throw new Error("Spend payload is invalid");
  }
  return {
    usedUsd: value.usedUsd,
    resetAt: value.resetAt,
    ...(value.poolUsd === undefined ? {} : { poolUsd: value.poolUsd }),
  };
};

export function parseClientCommand(message: string): ClientCommand {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch (error) {
    throw new InvalidClientCommand("Message must contain valid JSON", { cause: error });
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new InvalidClientCommand("Message must be a command object");
  }

  if (value.type === "presence.typing") {
    if (typeof value.typing !== "boolean") {
      throw new InvalidClientCommand("typing must be a boolean");
    }
    return {
      type: value.type,
      conversationId: requireId(value.conversationId, "conversationId"),
      typing: value.typing,
    };
  }

  if (value.type === "client.report") {
    const text = (name: keyof typeof MAX_CLIENT_REPORT): string => {
      const part = value[name];
      if (typeof part !== "string") throw new InvalidClientCommand(`${name} must be a string`);
      // A report is cut to its limit: a long stack is still a report.
      return part.slice(0, MAX_CLIENT_REPORT[name]);
    };
    const kind = CLIENT_REPORT_KINDS.find((each) => each === value.kind);
    if (kind === undefined) throw new InvalidClientCommand("kind is not a report kind");
    // A report with no words is still a report: refusing it would close the socket of the client that failed.
    return {
      type: value.type,
      kind,
      message: text("message"),
      detail: text("detail"),
      build: text("build"),
      route: text("route"),
    };
  }

  const requestId = requireRequestId(value.requestId);
  // The host's own ids all contain a colon, so a client's id can never be one of them.
  if (requestId.includes(":")) throw new InvalidClientCommand("requestId may not contain a colon");
  switch (value.type) {
    case "conversation.open": {
      const fromEntryId = optionalId(value.fromEntryId, "fromEntryId");
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        ...(fromEntryId === undefined ? {} : { fromEntryId }),
      };
    }
    case "conversation.create": {
      if (value.name !== undefined && typeof value.name !== "string")
        throw new InvalidClientCommand("name must be a string");
      if (value.picture !== undefined && !isBotPicture(value.picture))
        throw new InvalidClientCommand("picture must be one of the bot pictures");
      const name = (value.name ?? "").trim().slice(0, MAX_BOT_NAME_CHARACTERS);
      let members: number[] | undefined;
      if (value.members !== undefined) {
        if (!Array.isArray(value.members))
          throw new InvalidClientCommand("members must be a list of conversation ids");
        members = [...new Set(value.members.map((id) => requireId(id, "members")))];
        if (members.length < MIN_GROUP_BOTS || members.length > MAX_GROUP_BOTS)
          throw new InvalidClientCommand(
            `a group chat holds ${MIN_GROUP_BOTS} to ${MAX_GROUP_BOTS} bots`,
          );
        if (value.picture !== undefined)
          throw new InvalidClientCommand("a group chat wears no picture of its own");
      }
      return {
        type: value.type,
        requestId,
        ...(name === "" ? {} : { name }),
        ...(value.picture === undefined ? {} : { picture: value.picture }),
        ...(members === undefined ? {} : { members }),
      };
    }
    case "conversation.manage": {
      const action = value.action as
        | {
            kind?: unknown;
            title?: unknown;
            archived?: unknown;
            pinned?: unknown;
            picture?: unknown;
            label?: unknown;
          }
        | undefined;
      if (!isRecord(action)) throw new InvalidClientCommand("action must be an object");
      const conversationId = requireId(value.conversationId, "conversationId");
      if (action.kind === "rename") {
        if (typeof action.title !== "string")
          throw new InvalidClientCommand("title must be a string");
        return {
          type: value.type,
          requestId,
          conversationId,
          action: { kind: "rename", title: action.title },
        };
      }
      if (action.kind === "picture") {
        if (!isBotPicture(action.picture))
          throw new InvalidClientCommand("picture must be one of the bot pictures");
        return {
          type: value.type,
          requestId,
          conversationId,
          action: { kind: "picture", picture: action.picture },
        };
      }
      if (action.kind === "label") {
        if (typeof action.label !== "string")
          throw new InvalidClientCommand("label must be a string");
        return {
          type: value.type,
          requestId,
          conversationId,
          action: { kind: "label", label: action.label },
        };
      }
      if (action.kind === "archive" || action.kind === "pin") {
        const field = action.kind === "archive" ? "archived" : "pinned";
        if (typeof action[field] !== "boolean")
          throw new InvalidClientCommand(`${field} must be a boolean`);
        return action.kind === "archive"
          ? {
              type: value.type,
              requestId,
              conversationId,
              action: { kind: "archive", archived: action.archived as boolean },
            }
          : {
              type: value.type,
              requestId,
              conversationId,
              action: { kind: "pin", pinned: action.pinned as boolean },
            };
      }
      if (action.kind === "delete")
        return { type: value.type, requestId, conversationId, action: { kind: "delete" } };
      throw new InvalidClientCommand("action.kind is not a change to a chat");
    }
    case "prompt.submit": {
      const images = parsePromptImages(value.images);
      if (typeof value.content !== "string") {
        throw new InvalidClientCommand("content must be a string");
      }
      if (value.content.trim().length === 0 && images.length === 0) {
        throw new InvalidClientCommand("content must contain text or an image");
      }
      if (value.content.length > MAX_PROMPT_CHARACTERS) {
        throw new InvalidClientCommand(`content cannot exceed ${MAX_PROMPT_CHARACTERS} characters`);
      }
      if (value.page !== undefined) {
        if (typeof value.page !== "string" || !/^p\d{1,20}$/u.test(value.page))
          throw new InvalidClientCommand("page must name a Library page");
        if (images.length > 0) throw new InvalidClientCommand("a page's message carries no image");
        if (value.content.length > MAX_PAGE_MESSAGE_CHARACTERS)
          throw new InvalidClientCommand(
            `a page's message cannot exceed ${MAX_PAGE_MESSAGE_CHARACTERS} characters`,
          );
      }
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        content: value.content,
        ...(images.length === 0 ? {} : { images }),
        ...(value.page === undefined ? {} : { page: value.page }),
      };
    }
    case "conversation.entries": {
      if (value.order !== "ascending" && value.order !== "descending") {
        throw new InvalidClientCommand("order must be ascending or descending");
      }
      if (
        typeof value.limit !== "number" ||
        !Number.isSafeInteger(value.limit) ||
        value.limit < 1 ||
        value.limit > MAX_ENTRY_PAGE
      ) {
        throw new InvalidClientCommand(`limit must be an integer from 1 to ${MAX_ENTRY_PAGE}`);
      }
      const minEntryId = optionalCommandId(value.minEntryId, "minEntryId");
      const maxEntryId = optionalCommandId(value.maxEntryId, "maxEntryId");
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        ...(minEntryId === undefined ? {} : { minEntryId }),
        ...(maxEntryId === undefined ? {} : { maxEntryId }),
        order: value.order,
        limit: value.limit,
      };
    }
    case "fork.submit": {
      if (typeof value.direction !== "string" || value.direction.trim().length === 0) {
        throw new InvalidClientCommand("direction must say what to do differently");
      }
      if (value.direction.length > MAX_PROMPT_CHARACTERS) {
        throw new InvalidClientCommand(
          `direction cannot exceed ${MAX_PROMPT_CHARACTERS} characters`,
        );
      }
      return {
        type: value.type,
        requestId,
        conversationId: requireId(value.conversationId, "conversationId"),
        entryId: requireId(value.entryId, "entryId"),
        direction: value.direction,
      };
    }
    case "session.search": {
      if (typeof value.term !== "string" || value.term.trim().length === 0) {
        throw new InvalidClientCommand("term must contain text");
      }
      if (value.term.length > MAX_SEARCH_TERM_CHARACTERS) {
        throw new InvalidClientCommand(
          `term cannot exceed ${MAX_SEARCH_TERM_CHARACTERS} characters`,
        );
      }
      return { type: value.type, requestId, term: value.term };
    }
    case "schedule.cancel":
    case "schedule.pause":
    case "schedule.resume":
    case "schedule.test": {
      if (typeof value.scheduleId !== "string" || value.scheduleId.trim().length === 0) {
        throw new InvalidClientCommand("scheduleId must name a scheduled instruction");
      }
      if (value.scheduleId.length > MAX_SCHEDULE_ID_CHARACTERS) {
        throw new InvalidClientCommand(
          `scheduleId cannot exceed ${MAX_SCHEDULE_ID_CHARACTERS} characters`,
        );
      }
      return { type: value.type, requestId, scheduleId: value.scheduleId };
    }
    case "library.manage": {
      if (
        typeof value.itemId !== "string" ||
        value.itemId.trim().length === 0 ||
        value.itemId.length > MAX_LIBRARY_ID_CHARACTERS
      ) {
        throw new InvalidClientCommand("itemId must name a Library item");
      }
      if (!LIBRARY_ACTIONS.some((action) => action === value.action)) {
        throw new InvalidClientCommand(`action must be one of ${LIBRARY_ACTIONS.join(", ")}`);
      }
      return {
        type: value.type,
        requestId,
        itemId: value.itemId,
        action: value.action as LibraryAction,
      };
    }
    case "library.grant": {
      if (
        typeof value.itemId !== "string" ||
        value.itemId.trim().length === 0 ||
        value.itemId.length > MAX_LIBRARY_ID_CHARACTERS
      ) {
        throw new InvalidClientCommand("itemId must name a Library item");
      }
      return { type: value.type, requestId, itemId: value.itemId };
    }
    case "draft.save":
      return { type: value.type, requestId, draft: requireDraft(value.draft) };
    case "draft.clear":
      return {
        type: value.type,
        requestId,
        ...(value.conversationId === undefined
          ? {}
          : { conversationId: requireId(value.conversationId, "conversationId") }),
      };
    case "approval.decide": {
      const decision = value.decision;
      if (decision !== "allow" && decision !== "always" && decision !== "deny") {
        throw new InvalidClientCommand("decision must be allow, always or deny");
      }
      if (value.body !== undefined && typeof value.body !== "string") {
        throw new InvalidClientCommand("body must be text");
      }
      if (typeof value.body === "string" && value.body.length > MAX_APPROVAL_BODY_CHARACTERS) {
        throw new InvalidClientCommand(
          `body cannot exceed ${MAX_APPROVAL_BODY_CHARACTERS} characters`,
        );
      }
      return {
        type: value.type,
        requestId,
        taskId: requireId(value.taskId, "taskId"),
        decision,
        ...(value.body === undefined ? {} : { body: value.body as string }),
      };
    }
    case "approval.rules": {
      if (value.confirmed !== undefined && value.confirmed !== true) {
        throw new InvalidClientCommand("confirmed must be true when present");
      }
      return {
        type: value.type,
        requestId,
        ...(value.change === undefined ? {} : { change: parseRulesChange(value.change) }),
        ...(value.confirmed === true ? { confirmed: true as const } : {}),
      };
    }
    default:
      throw new InvalidClientCommand(`Unknown command type: ${value.type}`);
  }
}

/** Optional text of a rule: absent, or words within the rule's bound. */
const ruleText = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_APPROVAL_RULE_CHARACTERS) {
    throw new InvalidClientCommand(
      `${name} must be text of at most ${MAX_APPROVAL_RULE_CHARACTERS} characters`,
    );
  }
  return value;
};

const parseRulesChange = (value: unknown): ApprovalRulesChange => {
  if (!isRecord(value)) throw new InvalidClientCommand("change must be an object");
  switch (value.action) {
    case "add": {
      if (value.effect !== "ask" && value.effect !== "allow") {
        throw new InvalidClientCommand("effect must be ask or allow");
      }
      const when = ruleText(value.when, "when")?.trim() ?? "";
      const tool = ruleText(value.tool, "tool")?.trim() ?? "";
      if (when === "" || tool === "") throw new InvalidClientCommand("a rule needs when and tool");
      const operation = ruleText(value.operation, "operation")?.trim();
      const target = ruleText(value.target, "target")?.trim();
      const contains = ruleText(value.contains, "contains");
      return {
        action: "add",
        effect: value.effect,
        when,
        tool,
        ...(operation === undefined || operation === "" ? {} : { operation }),
        ...(target === undefined || target === "" ? {} : { target }),
        ...(contains === undefined || contains === "" ? {} : { contains }),
      };
    }
    case "remove":
      if (typeof value.id !== "string" || value.id === "") {
        throw new InvalidClientCommand("id must name a rule");
      }
      return { action: "remove", id: value.id };
    case "auto_review":
      if (typeof value.on !== "boolean") throw new InvalidClientCommand("on must be a boolean");
      return { action: "auto_review", on: value.on };
    default:
      throw new InvalidClientCommand("action must be add, remove or auto_review");
  }
};

const isRulesSummary = (value: unknown): value is ApprovalRulesSummary =>
  isRecord(value) &&
  typeof value.autoReview === "boolean" &&
  Array.isArray(value.rules) &&
  value.rules.every(
    (rule) =>
      isRecord(rule) &&
      typeof rule.id === "string" &&
      (rule.effect === "ask" || rule.effect === "allow") &&
      typeof rule.when === "string" &&
      typeof rule.tool === "string" &&
      ["operation", "target", "contains"].every(
        (key) => rule[key] === undefined || typeof rule[key] === "string",
      ),
  );

const isSearchMatches = (value: unknown): value is SearchMatch[] =>
  Array.isArray(value) &&
  value.every(
    (match) =>
      isRecord(match) &&
      typeof match.conversationId === "number" &&
      typeof match.entryId === "number" &&
      (match.role === "user" || match.role === "assistant") &&
      (match.author === undefined || typeof match.author === "string") &&
      typeof match.snippet === "string" &&
      typeof match.at === "number",
  );

/** Validate the application envelope. View payloads remain owned by pi-durable's typed protocol. */
/** The config override a snapshot states, or `undefined` when it states none. */
function parseConfigOverride(
  value: unknown,
): { keys: readonly string[]; by: string; at: number } | undefined {
  if (!isRecord(value) || !Array.isArray(value.keys) || typeof value.by !== "string") {
    return undefined;
  }
  return {
    keys: value.keys.filter((key): key is string => typeof key === "string"),
    by: value.by,
    at: typeof value.at === "number" ? value.at : 0,
  };
}

/** The draft a snapshot carries, read as the session stored it: a part that does not read is its empty value. */
const parseDraft = (value: unknown): Draft => {
  if (!isRecord(value)) return EMPTY_DRAFT;
  const text = (part: unknown): string => (typeof part === "string" ? part : "");
  const conversationId =
    typeof value.conversationId === "number" && Number.isSafeInteger(value.conversationId)
      ? value.conversationId
      : 0;
  const images: DraftImage[] = [];
  if (Array.isArray(value.images)) {
    for (const image of value.images) {
      if (
        isRecord(image) &&
        typeof image.path === "string" &&
        typeof image.type === "string" &&
        typeof image.name === "string" &&
        typeof image.bytes === "number"
      ) {
        images.push({ path: image.path, type: image.type, name: image.name, bytes: image.bytes });
      }
    }
  }
  return {
    text: text(value.text),
    quoteAuthor: text(value.quoteAuthor),
    quoteText: text(value.quoteText),
    conversationId,
    images,
  };
};

export function parseServerEventEnvelope(message: string): ServerEvent {
  const value: unknown = JSON.parse(message);
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error("Server message is not an event object");
  }

  switch (value.type) {
    case "session.snapshot": {
      if (!isRecord(value.session) || !Array.isArray(value.session.conversations)) {
        throw new Error("Session snapshot payload is invalid");
      }
      const conversations = value.session.conversations.map(parseConversationSummary);
      const config = parseConfigOverride(value.session.config);
      return {
        type: value.type,
        session: {
          conversations,
          ...(typeof value.session.primaryBot === "number" &&
          Number.isSafeInteger(value.session.primaryBot) &&
          value.session.primaryBot > ROOT_CONVERSATION_ID
            ? { primaryBot: value.session.primaryBot }
            : {}),
          ...(typeof value.session.resetId === "string" ? { resetId: value.session.resetId } : {}),
          ...(value.session.activity === undefined
            ? {}
            : { activity: parseActivityGraph(value.session.activity) }),
          ...(value.session.scheduled === undefined
            ? {}
            : { scheduled: parseScheduled(value.session.scheduled) }),
          ...(value.session.spend === undefined ? {} : { spend: parseSpend(value.session.spend) }),
          ...(value.session.library === undefined
            ? {}
            : { library: parseLibrary(value.session.library) }),
          ...(value.session.forms === undefined ? {} : { forms: parseForms(value.session.forms) }),
          ...(typeof value.session.version === "string" ? { version: value.session.version } : {}),
          ...(config === undefined ? {} : { config }),
          ...(value.session.draft === undefined ? {} : { draft: parseDraft(value.session.draft) }),
        },
      };
    }
    case "session.scheduled":
      return {
        type: value.type,
        scheduled: parseScheduled(value.scheduled),
      };
    case "session.spend":
      return { type: value.type, spend: parseSpend(value.spend) };
    case "session.library":
      return { type: value.type, library: parseLibrary(value.library) };
    case "session.forms":
      return { type: value.type, forms: parseForms(value.forms) };
    case "conversation.created":
      return { type: value.type, conversation: parseConversationSummary(value.conversation) };
    case "session.activity":
      return { type: value.type, activity: parseActivityGraph(value.activity) };
    case "conversation.view": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (
        !isRecord(value.view) ||
        !isRecord(value.view.conversation) ||
        !Array.isArray(value.view.entries) ||
        !isRecord(value.view.docs)
      ) {
        throw new Error("Conversation view payload is invalid");
      }
      return {
        type: value.type,
        conversationId,
        view: value.view as unknown as ConversationView,
      };
    }
    case "conversation.ops": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (!Array.isArray(value.ops)) throw new Error("Conversation operations payload is invalid");
      for (const op of value.ops) assertValidOp(op);
      return { type: value.type, conversationId, ops: value.ops as Op[] };
    }
    case "presence.typing": {
      const conversationId = requireId(value.conversationId, "conversationId");
      if (
        !Array.isArray(value.usernames) ||
        !value.usernames.every((username) => typeof username === "string")
      ) {
        throw new Error("Typing presence payload is invalid");
      }
      return { type: value.type, conversationId, usernames: value.usernames };
    }
    case "command.result": {
      const requestId = requireRequestId(value.requestId);
      const command = requireCommandType(value.command);
      if (value.ok === true) {
        const conversationId = optionalId(value.conversationId, "conversationId");
        const submissionId = optionalId(value.submissionId, "submissionId");
        const receipt: CommandReceipt = {
          type: value.type,
          requestId,
          ok: value.ok,
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(submissionId === undefined ? {} : { submissionId }),
        };
        if (command === "conversation.entries") {
          if (
            !isRecord(value.page) ||
            !Array.isArray(value.page.items) ||
            !value.page.items.every(isRecord) ||
            (value.page.next !== undefined && !isRecord(value.page.next))
          ) {
            throw new Error("Entries page is invalid");
          }
          // Entry records and cursors belong to pi-durable; only validate their envelope here.
          return { ...receipt, command, page: value.page as unknown as EntriesPage };
        }
        if (command === "session.search") {
          if (!isSearchMatches(value.matches)) throw new Error("Search matches are invalid");
          return {
            ...receipt,
            command,
            matches: value.matches,
            ...(value.truncated === true ? { truncated: true } : {}),
          };
        }
        if (command === "approval.rules") {
          if (!isRulesSummary(value.rules)) throw new Error("Approval rules are invalid");
          return { ...receipt, command, rules: value.rules };
        }
        if (command === "library.grant") {
          if (typeof value.grant !== "string") throw new Error("Page grant is invalid");
          return { ...receipt, command, grant: value.grant };
        }
        return { ...receipt, command };
      }
      if (value.ok === false) {
        return {
          type: value.type,
          command,
          requestId,
          ok: false,
          error: requireError(value.error),
        };
      }
      throw new Error("Command result payload is invalid");
    }
    case "error":
      return { type: value.type, error: requireError(value.error) };
    default:
      throw new Error(`Unknown server event: ${value.type}`);
  }
}
