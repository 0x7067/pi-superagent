import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, NestedToolCalls } from "@earendil-works/pi-ai";
import type {
  AgentState,
  CompactionReason,
  EntryRecord,
  InboxState,
  LiveState,
  RunFailure,
  ToolDiagnostic,
  ToolSlot,
  TranscriptItem,
  TranscriptView,
  UsageState,
} from "@earendil-works/pi-durable";
import { CompactionEntry, ResetEntry, ToolResultEntry } from "@earendil-works/pi-durable/entries";
import { parseScheduledInstruction } from "../recurrence.ts";
import type { Draft } from "../draft.ts";
import {
  ROOT_CONVERSATION_ID,
  type ActivityGraph,
  queuedInputs,
  botPost,
  isOwnReply,
  REPLY_TOOL_NAME,
  EMPTY_ANSWER_LINE,
  EMPTY_ANSWER_NUDGE,
  personInput,
  PERSON_INPUT_KIND,
  WORKER_INPUT_KIND,
  PERSON_CARD_TOOLS,
  turnOpener,
  type ConversationSummary,
  type LibraryItemSummary,
  type ScheduledSummary,
  type SpendSummary,
  type SecureFormSummary,
  type QueuedInput,
  type ServerEvent,
  type VoiceNote,
  type FromPage,
} from "../protocol.ts";
import { approvalDecided, type ApprovalDecided } from "../approval-protocol.ts";
import { isRecord } from "../record.ts";
import type { SettingsSummary } from "../settings.ts";

/** An image a message carries, as its entry stored it: its type, and its bytes in base64. */
export interface TranscriptImage {
  readonly type: string;
  readonly data: string;
}

export interface TranscriptToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface TranscriptToolResult {
  readonly callId: string;
  readonly name: string;
  readonly isError: boolean;
  readonly details?: unknown;
  readonly nestedCalls?: NestedToolCalls;
}

export interface TranscriptEntry {
  readonly id: number;
  readonly conversationId: number;
  readonly kind: string;
  readonly role:
    | "user"
    | "assistant"
    | "system"
    | "tool"
    | "scheduled"
    | "compaction"
    | "reset"
    | "failure"
    | "event"
    /**
     * The model's own context: its system prompt and each change to it (a section re-rendered, the clock moved on).
     * pi-durable keeps them in the transcript for the model, and they are no one's words in the chat.
     */
    | "context";
  readonly text: string;
  /** What the assistant message reported about itself, when it is one: the tokens and cost a turn sums. */
  readonly usage?: Readonly<{ tokens: number; cost: number }>;
  /** Milliseconds the assistant message took, measured by the harness; absent for legacy messages. */
  readonly durationMs?: number;
  /** The images the message carries, drawn after its words; absent when it has none. */
  readonly images?: readonly TranscriptImage[];
  /** The voice note a person's message was, when it was one: its words are the transcript. */
  readonly voice?: VoiceNote;
  /** The embedded page whose proposed words the person sent, when the message is one. */
  readonly page?: FromPage;
  readonly timestamp?: number;
  readonly diagnostics?: readonly ToolDiagnostic[];
  readonly toolCalls?: readonly TranscriptToolCall[];
  readonly toolResult?: TranscriptToolResult;
  /** Who said it, when a bot spoke in a group chat: its picture and name, which the row shows above its words. */
  readonly speaker?: { readonly name: string; readonly picture: string };
  /** A person's answer to an approval card, kept as a quiet line: Allowed or Denied, and what was decided. */
  readonly decided?: Pick<ApprovalDecided, "decision" | "title" | "savedRule">;
}

/** Entries the client has not loaded, between two it has: `after` and `upTo` are exclusive. */
export type TranscriptGap = Extract<TranscriptItem, { readonly kind: "gap" }>;

export interface LiveConversation {
  readonly active: boolean;
  readonly text: string;
  readonly retry?: {
    readonly at: number;
    readonly error: string;
  };
}

export interface ToolProgress {
  readonly callId: string;
  readonly name: string;
  /** The live slot's status. A parked call (`sleeping`, `waiting`) has no output and reads as waiting. */
  readonly status: ToolSlot["status"];
  readonly output?: string;
  readonly details?: JsonValue;
  readonly diagnostics?: readonly ToolDiagnostic[];
}

export interface LiveCompaction {
  readonly taskId: number;
  readonly reason: CompactionReason;
  readonly blocking: boolean;
}

/** What the client renders of one conversation, derived from its view. */
export interface ConversationSnapshot {
  readonly id: number;
  readonly entries: readonly TranscriptEntry[];
  /** The transcript continues before the oldest entry loaded. */
  readonly earlier: boolean;
  /** Ranges between loaded entries that are still missing, as after a reconnect. */
  readonly gaps: readonly TranscriptGap[];
  readonly partial?: AssistantMessage;
  readonly generationId?: number;
  readonly live: LiveConversation | null;
  readonly tools: readonly ToolProgress[];
  readonly compactions: readonly LiveCompaction[];
  /** Inputs submitted during a running turn, waiting to be placed after it. */
  readonly queued: readonly QueuedInput[];
  readonly typing: readonly string[];
  readonly agent?: Readonly<AgentState>;
  readonly usage?: Readonly<UsageState>;
  /** Why the last run or compaction ended without a result, until a later one starts. */
  readonly failure?: {
    readonly taskId: number;
    readonly kind: string;
    readonly message: string;
    /** The person stopped the turn. It is not a failure and offers no retry. */
    readonly stopped?: true;
  };
}

export interface SessionState {
  readonly conversations: readonly ConversationSummary[];
  readonly primaryBot: number;
  readonly activeConversationId?: number;
  readonly snapshots: Readonly<Record<number, ConversationSnapshot>>;
  readonly activity?: ActivityGraph;
  readonly scheduled: readonly ScheduledSummary[];
  /** The week's spend against the workspace's pool; absent while it has none. */
  readonly spend?: SpendSummary;
  /** What the bots made, newest first. */
  readonly library: readonly LibraryItemSummary[];
  /** The Secure Forms waiting for a person. */
  readonly forms: readonly SecureFormSummary[];
  /**
   * What this person was writing when they left, as the session keeps it: their own draft, restored into the composer
   * wherever they open the app. Absent while they have written nothing, or after they sent it.
   */
  readonly unsent?: Extract<ServerEvent, { type: "conversation.unsent" }>;
  readonly draft?: Draft;
  /** The workspace's settings a person set; absent while there are none. */
  readonly config?: SettingsSummary;
  readonly error?: string;
}

export type SessionAction =
  | { readonly type: "select"; readonly conversationId: number }
  | { readonly type: "event"; readonly event: ServerEvent }
  /** A conversation's view with the client's whole transcript (`ConversationTranscript.merge()`). */
  | { readonly type: "view"; readonly conversationId: number; readonly view: TranscriptView }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "clear-error" };

export const initialSessionState: SessionState = {
  conversations: [],
  primaryBot: ROOT_CONVERSATION_ID,
  snapshots: {},
  scheduled: [],
  library: [],
  forms: [],
};

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case "select": {
      const { unsent: _unsent, ...rest } = state;
      return { ...rest, activeConversationId: action.conversationId, error: undefined };
    }
    case "error":
      return { ...state, error: action.message };
    case "clear-error":
      return { ...state, error: undefined };
    case "event":
      return reduceServerEvent(state, action.event);
    case "view": {
      const typing = state.snapshots[action.conversationId]?.typing ?? [];
      return {
        ...state,
        snapshots: {
          ...state.snapshots,
          [action.conversationId]: conversationSnapshot(action.conversationId, action.view, typing),
        },
      };
    }
  }
}

function reduceServerEvent(state: SessionState, event: ServerEvent): SessionState {
  switch (event.type) {
    case "session.snapshot": {
      const conversations = event.session.conversations;
      const selectedStillExists = conversations.some(({ id }) => id === state.activeConversationId);
      const activeConversationId = selectedStillExists
        ? state.activeConversationId
        : (conversations.find(({ id }) => id === ROOT_CONVERSATION_ID)?.id ?? conversations[0]?.id);
      // A snapshot says the whole session: a pool it does not carry is gone.
      const { spend: _spend, ...kept } = state;
      return {
        ...kept,
        conversations,
        primaryBot: event.session.primaryBot ?? ROOT_CONVERSATION_ID,
        activeConversationId,
        ...(event.session.activity === undefined ? {} : { activity: event.session.activity }),
        scheduled: event.session.scheduled ?? [],
        ...(event.session.spend === undefined ? {} : { spend: event.session.spend }),
        library: event.session.library ?? [],
        forms: event.session.forms ?? [],
        // One line an override sets, one line clearing it clears: every snapshot says what is in force.
        config: event.session.config,
        // The person's draft arrives with their snapshot and leaves with it: a snapshot without one means they have
        // nothing waiting, and a restored draft is not re-reported as still unsent by an old snapshot.
        draft: event.session.draft,
      };
    }
    case "session.scheduled":
      return { ...state, scheduled: event.scheduled };
    case "session.spend": {
      // No pool takes no space: a cleared pool takes the usage away with it.
      const { spend: _spend, ...rest } = state;
      return event.spend.poolUsd === undefined ? rest : { ...rest, spend: event.spend };
    }
    case "session.library":
      return { ...state, library: event.library };
    case "conversation.unsent":
      return { ...state, unsent: event };
    case "session.forms":
      return { ...state, forms: event.forms };
    case "conversation.created": {
      // A row changed. A change of its attributes alone carries no line and no failed state: the last ones stay.
      const was = state.conversations.find(({ id }) => id === event.conversation.id);
      const conversations = [
        ...state.conversations.filter(({ id }) => id !== event.conversation.id),
        {
          ...event.conversation,
          ...(event.conversation.said === undefined && was?.said !== undefined
            ? { said: was.said, saidId: was.saidId }
            : {}),
          ...(event.conversation.failed === undefined && was?.failed !== undefined
            ? { failed: was.failed }
            : {}),
        },
      ].sort((left, right) => left.id - right.id);
      return { ...state, conversations };
    }
    case "session.activity":
      return { ...state, activity: event.activity };
    // Views and their operations are merged into the conversation's transcript first; see `view` actions.
    case "conversation.view":
    case "conversation.ops":
      return state;
    case "presence.typing": {
      const before =
        state.snapshots[event.conversationId] ?? emptyConversation(event.conversationId);
      return {
        ...state,
        snapshots: {
          ...state.snapshots,
          [event.conversationId]: { ...before, typing: event.usernames },
        },
      };
    }
    case "command.result":
      return event.ok ? state : { ...state, error: event.error.message };
    case "error":
      return { ...state, error: event.error.message };
  }
}

const emptyConversation = (id: number): ConversationSnapshot => ({
  id,
  entries: [],
  earlier: false,
  gaps: [],
  live: null,
  tools: [],
  compactions: [],
  queued: [],
  typing: [],
});

/**
 * Everything the client draws of a conversation is state in its view: the transcript, and `pi.live` for the run,
 * the streamed answer, tool progress, compactions and failures; `pi.inbox`, `pi.agent`, and `pi.usage` beside it.
 */
export function conversationSnapshot(
  id: number,
  view: TranscriptView,
  typing: readonly string[] = [],
): ConversationSnapshot {
  const raw = (view.docs["pi.live"] ?? {}) as unknown as LiveState;
  // A run the bot takes for a group, and its failure, are the group's: its own chat shows neither the answer as it
  // streams nor the failure. A run whose first entry the view does not hold shows, as before.
  const groupRun = groupTurn(view.items, raw.run?.first);
  const live: LiveState = {
    ...raw,
    ...(groupRun ? { run: undefined, generation: undefined, tools: [] } : {}),
    ...(groupTurn(view.items, raw.runFailure?.first) ? { runFailure: undefined } : {}),
  };
  const partial = live.generation?.message as AssistantMessage | undefined;
  const latestRequest =
    live.runFailure?.first === undefined
      ? undefined
      : view.items.findLast(
          (item) => item.kind === "entry" && item.entry.kind === PERSON_INPUT_KIND,
        );
  const failure = conversationFailure(
    live,
    latestRequest?.kind === "entry" ? latestRequest.entry.id : undefined,
  );
  const agent = view.docs["pi.agent"] as AgentState | undefined;
  const usage = view.docs["pi.usage"] as unknown as UsageState | undefined;
  return {
    id,
    entries: chatEntries(view.items).map(transcriptEntry),
    earlier: view.items[0]?.kind === "earlier",
    gaps: view.items.filter((item): item is TranscriptGap => item.kind === "gap"),
    generationId: live.run?.taskId,
    live: liveConversation(
      live.run !== undefined,
      partial,
      live.generation?.retry,
      live.run !== undefined && lastTurnReplied(view.items),
    ),
    tools: (live.tools ?? []).map((slot) => ({
      callId: slot.callId,
      name: slot.name,
      status: slot.status,
      ...(slot.output === undefined ? {} : { output: slot.output }),
      ...(slot.details === undefined ? {} : { details: slot.details }),
      ...(slot.diagnostics === undefined ? {} : { diagnostics: slot.diagnostics }),
    })),
    compactions: (live.compactions ?? []).map(({ taskId, trigger, blocking }) => ({
      taskId,
      reason: trigger,
      blocking,
    })),
    queued: queuedInputs(view.docs["pi.inbox"] as InboxState | undefined),
    typing,
    ...(partial === undefined ? {} : { partial }),
    ...(agent === undefined ? {} : { agent }),
    ...(usage === undefined ? {} : { usage }),
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * The entries a person reads in a conversation, oldest first. A group's message to a member bot opens a turn the bot
 * takes for the group, where the person reads it: that turn is not part of the bot's own chat, up to the next turn
 * something else opens, but for a card only the person acts on (`PERSON_CARD_TOOLS`), which the group cannot show. A gap
 * ends what is known of a turn, so the entries after it show. In a turn of the bot's own chat that sent a reply
 * (src/reply.ts), the reply is the bot's message, and its working notes and the reply's own call fold away
 * (`withoutNotes`): the steps stay as the turn's work. A turn that sent none reads as it always did.
 */
function chatEntries(items: TranscriptView["items"]): EntryRecord[] {
  const shown: EntryRecord[] = [];
  let group = false;
  let turn: EntryRecord[] = [];
  const endTurn = () => {
    if (turn.some(isOwnReply))
      for (const entry of turn) {
        const kept = withoutNotes(entry);
        if (kept !== undefined) shown.push(kept);
      }
    else shown.push(...turn);
    turn = [];
  };
  for (const item of items) {
    if (item.kind !== "entry") {
      endTurn();
      group = false;
      continue;
    }
    const opens = turnOpener(item.entry);
    if (opens !== undefined) {
      endTurn();
      group = opens === "group";
    }
    if (item.entry.kind === WORKER_INPUT_KIND) continue;
    if (!group) turn.push(item.entry);
    else {
      const card = cardOf(item.entry);
      if (card !== undefined) shown.push(card);
    }
  }
  endTurn();
  return shown;
}

/**
 * What of an entry in a turn that replied the person reads: an answer's tool calls but `reply`, without its text, and
 * every other entry but the reply call's result; `undefined` for that result. An answer left with no call stays as an
 * empty one, so the turn's footer still counts its time and its cost.
 */
function withoutNotes(entry: EntryRecord): EntryRecord | undefined {
  const first = entry.model?.[0];
  if (first?.role === "toolResult") return first.toolName === REPLY_TOOL_NAME ? undefined : entry;
  if (first?.role !== "assistant") return entry;
  const calls = first.content.filter(
    (part) => part.type === "toolCall" && part.name !== REPLY_TOOL_NAME,
  );
  return { ...entry, model: [{ ...first, content: calls }, ...(entry.model?.slice(1) ?? [])] };
}

/**
 * What of an entry in a group's turn the bot's own chat shows: a card's call, without the group's words or the other
 * calls beside it, and the card's result; `undefined` for the rest.
 */
function cardOf(entry: EntryRecord): EntryRecord | undefined {
  const first = entry.model?.[0];
  if (first?.role === "toolResult")
    return PERSON_CARD_TOOLS.includes(first.toolName) ? entry : undefined;
  if (first?.role !== "assistant") return undefined;
  const calls = first.content.filter(
    (part) => part.type === "toolCall" && PERSON_CARD_TOOLS.includes(part.name),
  );
  return calls.length === 0
    ? undefined
    : { ...entry, model: [{ ...first, content: calls }, ...(entry.model?.slice(1) ?? [])] };
}

/** Whether the entry with this id, in the view, opens a turn taken for a group. */
const groupTurn = (items: TranscriptView["items"], id: number | undefined): boolean =>
  id !== undefined &&
  items.some(
    (item) => item.kind === "entry" && item.entry.id === id && turnOpener(item.entry) === "group",
  );

const RUN_FAILURE_REASONS: Record<RunFailure["reason"], string> = {
  model_error: "The model request failed",
  no_model: "No model is available",
  aborted: "The run was aborted",
  reset: "The context was reset",
  faulted: "The run faulted",
  orphaned: "The run's task cannot run here",
  interrupted: "The server stopped while the model was answering",
  restart_limit: "The run was cut off too often",
  nothing_to_answer: "There was nothing to answer",
  turn_limit: "The run reached its tool round limit",
};

function conversationFailure(
  live: LiveState,
  latestRequest?: number,
): ConversationSnapshot["failure"] {
  const run = live.runFailure;
  if (
    run !== undefined &&
    (run.first === undefined || latestRequest === undefined || run.first >= latestRequest)
  ) {
    const reason = RUN_FAILURE_REASONS[run.reason] ?? run.reason;
    return {
      taskId: run.taskId,
      kind: "Run",
      message: run.detail === undefined ? reason : `${reason}: ${run.detail}`,
      // A turn the person stopped is not a failure: the transcript says Stopped, and Needs you stays clear.
      ...(run.reason === "aborted" ? { stopped: true as const } : {}),
    };
  }
  const compaction = live.compactionFailure;
  return compaction === undefined
    ? undefined
    : { taskId: compaction.taskId, kind: "Compaction", message: compaction.error };
}

/** Whether the newest turn has sent a reply: from then on the bot's other text in it is working notes. */
function lastTurnReplied(items: TranscriptView["items"]): boolean {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item?.kind !== "entry") return false;
    if (isOwnReply(item.entry)) return true;
    if (turnOpener(item.entry) !== undefined) return false;
  }
  return false;
}

/**
 * What streams while the bot works: the `reply` it is writing, or, in a turn that has not replied, its text, which may
 * be the answer. After a reply, its other text is notes the person does not read.
 */
function liveConversation(
  active: boolean,
  partial: AssistantMessage | undefined,
  retry: LiveConversation["retry"],
  replied: boolean,
): LiveConversation | null {
  if (!active && partial === undefined && retry === undefined) return null;
  return {
    active,
    text:
      partial === undefined
        ? ""
        : (replyText(partial.content) ?? (replied ? "" : assistantText(partial.content))),
    ...(retry === undefined ? {} : { retry }),
  };
}

function transcriptEntry(entry: EntryRecord): TranscriptEntry {
  const first = entry.model?.[0];
  const images = messageImages(entry.model);
  const base = {
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    ...(images.length === 0 ? {} : { images }),
    ...(first === undefined ? {} : { timestamp: first.timestamp }),
  };
  const person = personInput(entry);
  if (person !== undefined)
    return {
      ...base,
      role: person.author === "" ? "system" : "user",
      text: person.author === "" ? person.text : `[${person.author}]\n${person.text}`,
      images: person.images,
      ...(person.voice === undefined ? {} : { voice: person.voice }),
      ...(person.page === undefined ? {} : { page: person.page }),
      ...(person.at === undefined ? {} : { timestamp: person.at }),
    };
  // A bot's answer in a group chat, in the bot's own name and picture, or its reply in its own chat, which needs neither.
  const posted = botPost(entry);
  if (posted !== undefined)
    return {
      ...base,
      role: "assistant",
      text: posted.text,
      ...(posted.from === entry.conversationId
        ? {}
        : { speaker: { name: posted.name, picture: posted.picture } }),
      timestamp: posted.at,
    };
  const decided = approvalDecided(entry);
  if (decided !== undefined)
    return {
      ...base,
      role: "system",
      text: "",
      decided: {
        decision: decided.decision,
        title: decided.title,
        ...(decided.savedRule === true ? { savedRule: true } : {}),
      },
      timestamp: decided.at,
    };
  if (CompactionEntry.is(entry)) {
    const text = first === undefined ? "" : messageText(first);
    return { ...base, role: "compaction", text: compactionSummary(text) };
  }
  if (ResetEntry.is(entry)) {
    const text = first === undefined ? "" : messageText(first);
    return { ...base, role: "reset", text: text || "Context reset" };
  }
  if (ToolResultEntry.is(entry) && first?.role === "toolResult") {
    const diagnostics = toolResultDiagnostics(entry.data);
    return {
      ...base,
      role: "tool",
      text: toolResultText(first.content, diagnostics.length > 0),
      ...(diagnostics.length === 0 ? {} : { diagnostics }),
      toolResult: {
        callId: first.toolCallId,
        name: first.toolName,
        isError: first.isError,
        ...(first.details === undefined ? {} : { details: first.details }),
        ...(first.nestedCalls === undefined ? {} : { nestedCalls: first.nestedCalls }),
      },
    };
  }
  const rawText =
    entry.model?.map(messageText).filter(Boolean).join("\n\n") ||
    (first?.role === "assistant"
      ? ""
      : entry.data === undefined
        ? entry.kind
        : JSON.stringify(entry.data));
  // The host's nudge after an empty answer is a user message to the model and no one's words: it reads as the host's
  // quiet line, and it continues the turn it follows rather than opening one.
  if (first?.role === "user" && rawText === EMPTY_ANSWER_NUDGE)
    return { ...base, role: "system", text: EMPTY_ANSWER_LINE };
  const scheduled = first?.role === "user" ? parseScheduledInstruction(rawText) : undefined;
  const role = scheduled === undefined ? messageRole(first) : "scheduled";
  const text = scheduled ?? rawText;
  const toolCalls =
    first?.role === "assistant"
      ? first.content.flatMap((part) =>
          part.type === "toolCall"
            ? [{ callId: part.id, name: part.name, args: part.arguments }]
            : [],
        )
      : [];
  return {
    ...base,
    role,
    text,
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
    ...(first?.role === "assistant" && first.usage !== undefined
      ? {
          usage: { tokens: first.usage.totalTokens, cost: first.usage.cost.total },
          ...(first.durationMs === undefined ? {} : { durationMs: first.durationMs }),
        }
      : {}),
  };
}

/** Compaction entries wrap the summary in the Harness's fixed `<summary>` framing. */
function compactionSummary(text: string): string {
  const match = /<summary>\n([\s\S]*)\n<\/summary>$/.exec(text);
  return match?.[1] ?? text;
}

/** Tool result content ends with a rendered `<harness>` block whenever the entry carries diagnostics. */
function toolResultText(content: readonly unknown[], hasDiagnostics: boolean): string {
  const parts = hasDiagnostics ? content.slice(0, -1) : content;
  return contentText(parts);
}

function toolResultDiagnostics(data: EntryRecord["data"]): readonly ToolDiagnostic[] {
  if (!isRecord(data) || !Array.isArray(data.diagnostics)) return [];
  return data.diagnostics.filter(isToolDiagnostic);
}

const DIAGNOSTIC_SEVERITIES: ReadonlySet<unknown> = new Set(["info", "warn", "error"]);

function isToolDiagnostic(value: unknown): value is ToolDiagnostic {
  return (
    isRecord(value) &&
    DIAGNOSTIC_SEVERITIES.has(value.severity) &&
    typeof value.message === "string" &&
    (value.code === undefined || typeof value.code === "string")
  );
}

function messageRole(message: Message | undefined): TranscriptEntry["role"] {
  switch (message?.role) {
    case "user":
    case "assistant":
      return message.role;
    case "system":
      return "context";
    case "toolResult":
      return "tool";
    default:
      return "event";
  }
}

function messageText(message: Message): string {
  switch (message.role) {
    case "system": {
      const content = contentText(message.content);
      const sections = Object.values(message.sections ?? {}).filter(
        (value): value is string => typeof value === "string",
      );
      return [content, ...sections].filter(Boolean).join("\n\n");
    }
    case "user":
      return contentText(message.content);
    case "assistant":
      return assistantText(message.content) || message.errorMessage || "";
    case "toolResult":
      return contentText(message.content);
  }
}

function contentText(content: string | readonly unknown[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      // An image with its bytes is drawn from them; one without is only named.
      if (part.type === "image") return transcriptImage(part) === undefined ? "[Image]" : "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** An image part, when it carries bytes and a type a host can draw. */
function transcriptImage(part: Record<string, unknown>): TranscriptImage | undefined {
  return part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"
    ? { type: part.mimeType, data: part.data }
    : undefined;
}

/** Every image the entry's messages carry, in order. */
function messageImages(messages: readonly Message[] | undefined): TranscriptImage[] {
  return (messages ?? []).flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) => {
          // Only a person's or a tool's content holds images; an assistant's never does.
          if (!isRecord(part)) return [];
          const image = transcriptImage(part);
          return image === undefined ? [] : [image];
        }),
  );
}

/** The message of a `reply` the model is writing, as far as it has come: what the person reads while it streams. */
function replyText(content: readonly unknown[]): string | undefined {
  for (const part of content)
    if (
      isRecord(part) &&
      part.type === "toolCall" &&
      part.name === REPLY_TOOL_NAME &&
      isRecord(part.arguments) &&
      typeof part.arguments.message === "string"
    )
      return part.arguments.message;
  return undefined;
}

function assistantText(content: readonly unknown[]): string {
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
