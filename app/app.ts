// The repository session's data: the sessions API (which lists the one session, or none), and its socket read through the shared
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox, work capsules, and protocol.
import { spawn } from "@exact/child-process";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import {
  CommandAcknowledgements,
  disconnected,
  type ConfirmedCommand,
  type SendCommand,
} from "./shared/client/command-acknowledgements.ts";
import { CommandOutbox, type RetriableCommand } from "./shared/client/command-outbox.ts";
import { buildActivity, type ActivityUnit } from "./shared/client/activity-tree.ts";
import { conversationFromLink } from "./shared/client/conversation-link.ts";
import { PageFrames } from "./shared/client/page-frame.ts";
import { quotedReply } from "./shared/client/quote.ts";
import {
  initialSessionState,
  sessionReducer,
  type SessionAction,
  type SessionState,
} from "./shared/client/session-state.ts";
import { TranscriptRanges, type TranscriptRead } from "@earendil-works/pi-durable/transcript";
import {
  IMAGE_REFUSALS,
  MAX_ENTRY_PAGE,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  MAX_PAGE_MESSAGE_CHARACTERS,
  MAX_PROMPT_CHARACTERS,
  MAX_VOICE_SECONDS,
  MAX_VOICE_BYTES,
  ROOT_CONVERSATION_ID,
  DEVICE_SIGNED_OUT,
  REPOSITORY_RESET_CLOSE,
  MAIN_BOT_NAME,
  MAIN_BOT_PICTURE,
  daysLabel,
  defaultBotPicture,
  VOICE_REFUSALS,
  voiceType,
  parseServerEventEnvelope,
  type ActivityGraph,
  type ApprovalCard,
  type ClientCommand,
  type ConversationSummary,
  type PromptImage,
  type ScheduledRun,
  type ScheduledSummary,
  type SecureFormSummary,
} from "./shared/protocol.ts";
import type { Answer, Result, Sources, StreamSocket } from "./app.contract.d.ts";
import { approvalRulesSources } from "./data/approval-rules.ts";
import { appsSources } from "./data/apps.ts";
import { authorized, scopeApi, useOrigin } from "./data/http.ts";
import { computerSources, computerBase, computerUrl } from "./data/computer.ts";
import { configSources, dollars } from "./data/config.ts";
import { conversationSources } from "./data/conversations.ts";
import { devicesSources } from "./data/devices.ts";
import { hooksSources } from "./data/hooks.ts";
import { imagesSources, imageType, toBase64 } from "./data/images.ts";
import { librarySources, libraryView } from "./data/library.ts";
import { machineSources } from "./data/machine.ts";
import { routineSources } from "./data/routines.ts";
import { searchSources } from "./data/search.ts";
import { transcriptView } from "./data/transcript.ts";
import { workspacesSources } from "./data/workspaces.ts";

const origin = import.meta.env.FIXTURE_URL ?? "https://backend.invalid";
useOrigin(origin);
const socketOrigin = origin.replace(/^http/, "ws");
const socketGrant = import.meta.env.FIXTURE_SOCKET_URL ?? "wss://backend.invalid";
const BUILD: string = import.meta.env.APP_BUILD ?? "unnamed";
// The microphone records a voice note into app:/tmp, which the upload reads from disk (src/voice-route.ts). On a Mac the
// app starts the laptop connector under Node from the person's PATH (`connectLaptop`).
export const grants = `net.fetch ${origin}\nnet.websocket ${socketGrant}\nfs.read doc:/\nfs.read app:/tmp\nfs.write app:/tmp\nfs.read app:/data\nfs.write app:/data\ndevice.microphone purpose.microphone\nprocess.spawn path:node`;

type PendingPage = { readonly conversationId: number; readonly read: TranscriptRead };

type Connection =
  | { readonly kind: "connecting" }
  | { readonly kind: "open"; readonly socket: StreamSocket; readonly ending?: string }
  | { readonly kind: "lost" }
  | { readonly kind: "failed"; readonly message: string };

const openSocket = (runtime: Runtime): StreamSocket | undefined =>
  runtime.connection.kind === "open" ? runtime.connection.socket : undefined;

const endFor = (runtime: Runtime, message: string): void => {
  if (runtime.connection.kind === "open") {
    runtime.connection = { ...runtime.connection, ending: message };
  }
};

type Runtime = {
  readonly scope: string;
  state: SessionState;
  views: Map<number, ConversationView>;
  windows: Map<number, TranscriptRanges>;
  pages: Map<string, PendingPage>;
  readonly acknowledgements: CommandAcknowledgements;
  readonly pageFrames: PageFrames;
  outbox: CommandOutbox;
  /** Liveness probes an open socket has not answered yet: one left here means the session stopped answering. */
  probes: Set<string>;
  connection: Connection;
  generation: number;
  failures: number;
  countedAttempt: number;
  conversationOpened: boolean;
  /** This connection has said something: until it has, the session is connecting, whatever the socket reports. */
  heard: boolean;
  selectedConversation: number;
  username: string;
  /** Each distinct draft the session reports for this person arrives once; the composer takes it once. */
  draftSeq: number;
  workspaceResetId: string | null;
  workspaceResetSeq: number;
  /** That draft as last seen, so a snapshot repeating it is not a new arrival. */
  draftSeen: string;
};
const runtimes = new Map<string, Runtime>();
let followedRuntime: Runtime | undefined;

const DEFAULT_FAILURE = "The session connection failed.";
const terminalProtocolClose = (code: number): boolean => code === 1002 || code === 1009;
/** The session closed the socket because this device's token was revoked: reconnecting with it cannot succeed. */
const signedOutClose = (code: number, reason: string): boolean =>
  code === 1008 && reason === DEVICE_SIGNED_OUT;

const retryDelay = (failures: number): number =>
  Math.round(Math.min(10_000, 1_000 * 1.3 ** failures));

const PAGE_SIZE = Math.min(50, MAX_ENTRY_PAGE);

/** Bytes as base64, a chunk at a time so a large picture does not overflow the call stack. */

// ---- A session's state, through the reducer.

const dispatch = (runtime: Runtime, action: SessionAction): void => {
  runtime.state = sessionReducer(runtime.state, action);
};

const newRuntime = (conversation: number, username: string, scope: string): Runtime => {
  const runtime: Runtime = {
    scope,
    state: initialSessionState,
    views: new Map(),
    windows: new Map(),
    pages: new Map(),
    acknowledgements: new CommandAcknowledgements((command) => sendFrame(runtime, command)),
    pageFrames: new PageFrames(origin),
    outbox: new CommandOutbox(),
    probes: new Set(),
    connection: { kind: "connecting" },
    generation: 0,
    failures: 0,
    countedAttempt: -1,
    conversationOpened: false,
    heard: false,
    selectedConversation: conversation,
    username,
    draftSeq: 0,
    draftSeen: "null",
    workspaceResetId: null,
    workspaceResetSeq: 0,
  };
  return runtime;
};

const windowOf = (runtime: Runtime, conversationId: number): TranscriptRanges => {
  let window = runtime.windows.get(conversationId);
  if (window === undefined) {
    window = new TranscriptRanges();
    runtime.windows.set(conversationId, window);
  }
  return window;
};

const openCommand = (runtime: Runtime, conversationId: number): ClientCommand => {
  const fromEntryId = runtime.windows.get(conversationId)?.resume?.from;
  return {
    type: "conversation.open",
    requestId: crypto.randomUUID(),
    conversationId,
    ...(fromEntryId === undefined ? {} : { fromEntryId }),
  };
};

const showView = (runtime: Runtime, conversationId: number, view: ConversationView): void => {
  runtime.views.set(conversationId, view);
  dispatch(runtime, {
    type: "view",
    conversationId,
    view: windowOf(runtime, conversationId).merge(view),
  });
};

type ClientReport = Extract<ClientCommand, { type: "client.report" }>;
const MAX_REPORTS = 10;
const reports: ClientReport[] = [];
const reported = new Set<string>();

const flushReports = (runtime: Runtime): void => {
  const socket = openSocket(runtime);
  if (socket === undefined) return;
  for (const each of reports.splice(0)) socket.send(JSON.stringify(each));
};

const report = (
  kind: ClientReport["kind"],
  message: string,
  detail: string,
  route: string,
): void => {
  const said = message.trim() === "" ? "error with no message" : message;
  const key = `${kind}|${said}`;
  if (reported.has(key) || reported.size >= MAX_REPORTS) return;
  reported.add(key);
  reports.push({ type: "client.report", kind, message: said, detail, build: BUILD, route });
};

const here = (): string => {
  const location = (globalThis as { location?: { pathname?: string } }).location;
  return location?.pathname ?? "";
};

const listen = (
  globalThis as { addEventListener?: (type: string, listener: (event: unknown) => void) => void }
).addEventListener;
if (typeof listen === "function") {
  const told = (event: unknown): void => {
    const { message, error, reason, filename, lineno } = event as {
      message?: unknown;
      error?: unknown;
      reason?: unknown;
      filename?: unknown;
      lineno?: unknown;
    };
    const cause = error ?? reason;
    const said =
      typeof message === "string" && message !== ""
        ? message
        : cause instanceof Error
          ? cause.message
          : String(cause ?? "");
    const stack = cause instanceof Error ? (cause.stack ?? "") : "";
    const at =
      typeof filename === "string" && filename !== "" ? `${filename}:${String(lineno)}` : "";
    report("error", said, [at, stack].filter((part) => part !== "").join("\n"), here());
  };
  listen.call(globalThis, "error", told);
  listen.call(globalThis, "unhandledrejection", told);
}

const sendFrame = (runtime: Runtime, command: ClientCommand): boolean => {
  const socket = openSocket(runtime);
  if (socket === undefined) {
    dispatch(runtime, { type: "error", message: "The session is not connected" });
    return false;
  }
  dispatch(runtime, { type: "clear-error" });
  socket.send(JSON.stringify(command));
  return true;
};

const submitMessage = (
  runtime: Runtime,
  message: Omit<RetriableCommand, "type" | "requestId">,
): Promise<Result<"submitPrompt">> =>
  new Promise((resolve) => {
    const command: RetriableCommand = {
      type: "prompt.submit",
      requestId: crypto.randomUUID(),
      ...message,
    };
    runtime.outbox.enqueue(command, (ok) =>
      resolve(ack(ok, ok ? "" : (runtime.state.error ?? ""))),
    );
    if (!sendFrame(runtime, command)) runtime.outbox.cancel(command.requestId);
  });

const requestPage = (runtime: Runtime, conversationId: number, read: TranscriptRead): boolean => {
  const asked = [...runtime.pages.values()].some(
    (each) =>
      each.conversationId === conversationId &&
      each.read.kind === read.kind &&
      (each.read.kind !== "gap" ||
        (read.kind === "gap" &&
          each.read.gap.after === read.gap.after &&
          each.read.gap.upTo === read.gap.upTo)),
  );
  if (asked) return true;
  const requestId = crypto.randomUUID();
  const sent = sendFrame(runtime, {
    type: "conversation.entries",
    requestId,
    conversationId,
    ...(read.query.minEntryId === undefined ? {} : { minEntryId: read.query.minEntryId }),
    ...(read.query.maxEntryId === undefined ? {} : { maxEntryId: read.query.maxEntryId }),
    order: read.query.order ?? "descending",
    limit: PAGE_SIZE,
  });
  if (sent) runtime.pages.set(requestId, { conversationId, read });
  return sent;
};

const receive = (runtime: Runtime, socket: StreamSocket, data: unknown): void => {
  if (typeof data !== "string") {
    endFor(runtime, "Server sent a binary protocol frame.");
    socket.close(3000, "Binary protocol frame");
    return;
  }
  let parsed;
  try {
    parsed = parseServerEventEnvelope(data);
  } catch {
    endFor(runtime, "Server sent an invalid protocol frame.");
    socket.close(3000, "Invalid protocol frame");
    return;
  }
  // Any answer proves the socket carries both ways: the probe that asked for it is done.
  if (parsed.type === "command.result") runtime.probes.delete(parsed.requestId);
  if (parsed.type === "conversation.view") {
    showView(runtime, parsed.conversationId, parsed.view);
    return;
  }
  if (parsed.type === "conversation.ops") {
    const view = runtime.views.get(parsed.conversationId);
    if (view !== undefined)
      showView(runtime, parsed.conversationId, applyImmutable(view, parsed.ops));
    return;
  }
  if (parsed.type === "command.result" && runtime.acknowledgements.receive(parsed)) return;
  if (parsed.type === "command.result" && parsed.command === "library.grant") {
    runtime.pageFrames.accept(parsed.requestId, parsed.ok ? parsed.grant : undefined);
    return;
  }
  if (parsed.type === "command.result" && parsed.command === "conversation.entries") {
    const pending = runtime.pages.get(parsed.requestId);
    runtime.pages.delete(parsed.requestId);
    if (pending === undefined) return;
    if (!parsed.ok) {
      dispatch(runtime, { type: "error", message: parsed.error.message });
      return;
    }
    const window = runtime.windows.get(pending.conversationId);
    const view = window?.acceptPage(pending.read, parsed.page);
    if (view !== undefined)
      dispatch(runtime, { type: "view", conversationId: pending.conversationId, view });
    return;
  }
  if (
    parsed.type === "error" &&
    (parsed.error.code === "invalid_message" ||
      parsed.error.code === "invalid_command" ||
      parsed.error.code === "frame_too_large")
  ) {
    endFor(runtime, parsed.error.message);
  }
  // A draft the session reports counts as one arrival when it differs from the one before it: the composer takes what
  // arrives once, and the snapshots that repeat it while the person types leave their sentence alone.
  if (parsed.type === "session.snapshot") {
    const resetId = parsed.session.resetId ?? "";
    if (runtime.workspaceResetId !== null && runtime.workspaceResetId !== resetId) {
      runtime.views.clear();
      runtime.windows.clear();
      runtime.state = initialSessionState;
      runtime.outbox.clear();
      runtime.workspaceResetSeq += 1;
    }
    runtime.workspaceResetId = resetId;
    const seen = JSON.stringify(parsed.session.draft ?? null);
    if (seen !== runtime.draftSeen) {
      runtime.draftSeen = seen;
      runtime.draftSeq += 1;
    }
  }
  dispatch(runtime, { type: "event", event: parsed });
  if (parsed.type === "session.snapshot" || parsed.type === "session.library")
    for (const command of runtime.pageFrames.requests(runtime.state.library))
      socket.send(JSON.stringify(command));
  if (parsed.type === "session.snapshot" && !runtime.conversationOpened) {
    runtime.conversationOpened = true;
    const desired = runtime.selectedConversation;
    const conversations = parsed.session.conversations;
    const conversationId = conversations.some(({ id }) => id === desired)
      ? desired
      : (conversations.find(({ id }) => id === ROOT_CONVERSATION_ID)?.id ?? conversations[0]?.id);
    if (conversationId !== undefined) {
      runtime.selectedConversation = conversationId;
      if (conversationId !== ROOT_CONVERSATION_ID) {
        dispatch(runtime, { type: "select", conversationId });
        socket.send(JSON.stringify(openCommand(runtime, conversationId)));
      }
    }
    runtime.outbox.replay((command) => socket.send(JSON.stringify(command)));
  }
  if (parsed.type === "command.result") runtime.outbox.acknowledge(parsed);
};

// ---- What the contract draws.

const connectionOf = ({ connection, heard }: Runtime): string => {
  switch (connection.kind) {
    case "open":
      if (connection.ending !== undefined) return "failed";
      // An open socket that has delivered nothing is not a live session: a network that stops delivering leaves it
      // open, and the handshake's own deadline takes it from here.
      return heard ? "live" : "connecting";
    case "lost":
      return "offline";
    case "failed":
      return "failed";
    case "connecting":
      return "connecting";
  }
};

const composerLimits = {
  promptCharacterLimit: MAX_PROMPT_CHARACTERS,
  voiceDurationLimitMs: MAX_VOICE_SECONDS * 1000,
};

const emptyLive = (status: string): Result<"follow"> => ({
  ...composerLimits,
  status,
  computerUrl: "",
  retryMs: 0,
  error: "",
  active: 0,
  primaryBot: ROOT_CONVERSATION_ID,
  activeTitle: "",
  activeLabel: "Conversation",
  chat: false,
  loaded: false,
  computerBase: "",
  entries: [],
  newest: 0,
  earlier: false,
  gaps: 0,
  gapEnd: 0,
  queued: [],
  responding: false,
  runningTurn: 0,
  runningVerb: "",
  liveText: "",
  liveBlocks: [],
  liveSteps: 0,
  retrying: "",
  compacting: "",
  failure: "",
  typing: "",
  needs: [],
  rows: [],
  archivedRows: [],
  archivedCount: 0,
  forks: [],
  decisions: [],
  draftText: "",
  draftQuoteAuthor: "",
  draftQuoteText: "",
  draftConversation: 0,
  draftImages: [],
  draftSeq: 0,
  workspaceResetSeq: 0,
  configKeys: "",
  configBy: "",
  configSince: 0,
  spendOn: false,
  spendUsed: "",
  spendPool: "",
  spendLeft: "",
  spendResetAt: 0,
  activityLoaded: false,
  work: [],
  scheduled: [],
  library: [],
  pageMessageLimit: MAX_PAGE_MESSAGE_CHARACTERS,
  forms: [],
  pulseLabel: "",
});

const workOf = (
  unit: ActivityUnit,
  conversations: readonly ConversationSummary[],
): Result<"follow">["work"][number] => {
  const summary = conversations.find(({ id }) => id === unit.conversationId);
  const title =
    unit.conversationId === ROOT_CONVERSATION_ID
      ? MAIN_BOT_NAME
      : unit.role === "subagent"
        ? unit.label === ""
          ? "Subagent"
          : `Subagent: ${unit.label}`
        : summary === undefined
          ? `Conversation ${unit.conversationId}`
          : conversationLabel(summary, true);
  return {
    id: unit.conversationId,
    kind: "chat",
    title,
    doing: unit.doing,
    section: unit.section,
    wakeAt: unit.wakeAt,
    // A subagent's work folds under the conversation that started it.
    parent: unit.role === "subagent" ? (summary?.owner?.conversationId ?? 0) : 0,
  };
};

const pulseOf = (units: readonly ActivityUnit[]): string => {
  const background = units.filter((unit) => unit.section === "working" && unit.role === "subagent");
  if (background.length === 0) return "";
  const first = background[0]!;
  if (background.length === 1)
    return first.label === "" ? "Subagent working…" : `Subagent: ${first.label}`;
  return `${background.length} background tasks active`;
};

type Row = Result<"follow">["rows"][number];

/**
 * Where a chat sorts among the person's own: pinned chats first, in the order they were pinned, then the rest newest
 * first. Unpinning puts a chat back where its id places it, and a change to another row moves nothing pinned.
 */
const chatOrder = (left: ConversationSummary, right: ConversationSummary): number => {
  if (left.pinnedAt !== undefined && right.pinnedAt !== undefined)
    return left.pinnedAt - right.pinnedAt;
  if (left.pinnedAt !== undefined) return -1;
  if (right.pinnedAt !== undefined) return 1;
  return right.id - left.id;
};

/**
 * A conversation's label: "Chat" for the main conversation of a workspace (`inWorkspace`), where a person talks to the
 * agent; the name its first request gave a chat or a fork; else its place in the session.
 */
const conversationLabel = (
  { id, owner, title }: ConversationSummary,
  inWorkspace: boolean,
): string => {
  if (id === ROOT_CONVERSATION_ID) return inWorkspace ? "Chat" : `Main conversation (id: ${id})`;
  // A chat a person started is named after its first message; one nobody has named yet reads "New bot".
  if (title !== undefined && title !== "") return title;
  if (owner === undefined) return inWorkspace ? "New bot" : `Conversation (id: ${id})`;
  return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
};

/** What a group chat's row draws where a bot draws its picture. */
const GROUP_PICTURE = "👥";

/**
 * Stable sidebar list: Main, the primary bot, first, then the person's own bots, then the forks, then the archived
 * chats in a section folded under its own toggle.
 */
const homeOf = (state: SessionState): { rows: Row[]; forks: Row[]; archivedRows: Row[] } => {
  const rows: Row[] = [];
  const forks: Row[] = [];
  const archived: Row[] = [];
  const main = state.conversations.find(({ id }) => id === ROOT_CONVERSATION_ID);
  if (main !== undefined) {
    // Main is the workspace's primary bot, with or without a repository: the person's first point of contact.
    // A row says one line of the last thing its bot said, as plain text, which the Worker lists with the row
    // (src/said.ts) and sends again whenever the bot says something.
    const phrase = main.said ?? "Ask it anything, or hand it a job";
    rows.push({
      id: main.id,
      kind: "chat",
      treeRoot: 0,
      branches: [],
      title: MAIN_BOT_NAME,
      phrase,
      failed: main.failed === true,
      searchText: `${MAIN_BOT_NAME} main chat bot ${phrase}`.toLowerCase(),
      manageable: false,
      pinned: false,
      archived: false,
      picture: MAIN_BOT_PICTURE,
      group: false,
      label: "",
    });
  }
  // A chat a person started is a bot of their own: it keeps its own row under Main, wearing its picture, named by the
  // person or by the agent after its first message (a bot with no name yet reads "New bot"). A pinned
  // chat sorts above the rest, in the order it was pinned; an archived one leaves this list for the folded section of
  // its own, so a chat that is both pinned and archived reads there, and unarchiving restores its pinned place.
  const chats = state.conversations
    .filter(({ id, owner }) => id !== ROOT_CONVERSATION_ID && owner === undefined)
    .sort(chatOrder);
  for (const chat of chats) {
    // A group chat of bots is a chat of the person's too: it wears its bots' count where a bot wears its picture.
    const group = chat.members !== undefined;
    const title =
      chat.title === undefined || chat.title === ""
        ? group
          ? "New group"
          : "New bot"
        : chat.title;
    const phrase = chat.said ?? (group ? `${chat.members?.length ?? 0} bots` : "Give it its job");
    const row: Row = {
      id: chat.id,
      kind: "chat",
      treeRoot: 0,
      branches: [],
      title,
      phrase,
      failed: chat.failed === true,
      searchText: `${title} ${chat.label ?? ""} ${phrase} chat bot`.toLowerCase(),
      // The four things a person may do to a chat of their own reach this row and no other: the main chat and a fork
      // belong to the session and the task that owns them.
      manageable: true,
      pinned: chat.pinnedAt !== undefined,
      archived: chat.archived === true,
      picture: group ? GROUP_PICTURE : (chat.picture ?? defaultBotPicture(chat.id)),
      group,
      label: chat.label ?? "",
    };
    (row.archived ? archived : rows).push(row);
  }
  // A conversation a person forked from a message keeps a row of its own, named by the request that opened it, so a
  // person can open it again after leaving it. A subagent's conversation carries no such name and stays in Activity.
  for (const conversation of state.conversations) {
    if (conversation.title === undefined || conversation.owner === undefined) continue;
    const title = conversationLabel(conversation, true);
    const phrase = conversation.said ?? "Forked conversation";
    forks.push({
      id: conversation.id,
      kind: "fork",
      treeRoot: 0,
      branches: [],
      title,
      phrase,
      failed: conversation.failed === true,
      searchText: `${title} ${phrase}`.toLowerCase(),
      manageable: false,
      pinned: false,
      archived: false,
      picture: "",
      group: false,
      label: "",
    });
  }
  const children = new Map<number, Row[]>();
  const byId = new Map(state.conversations.map((c) => [c.id, c]));
  const visible = new Set([...rows, ...archived, ...forks].map((row) => row.id));
  for (const fork of forks.toSorted((left, right) => left.id - right.id)) {
    const source = byId.get(fork.id);
    let parent = source?.forkParent ?? source?.owner?.conversationId;
    // A subagent has no roster row. Attach its fork below the bot whose conversation owns it.
    const visited = new Set<number>();
    while (parent !== undefined && !visible.has(parent) && !visited.has(parent)) {
      visited.add(parent);
      parent = byId.get(parent)?.owner?.conversationId;
    }
    if (parent === undefined || !visible.has(parent)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(fork);
    children.set(parent, siblings);
  }
  for (const root of [...rows, ...archived]) {
    const pending = (children.get(root.id) ?? []).map((row) => ({ row, depth: 1 })).reverse();
    while (pending.length) {
      const { row, depth } = pending.pop()!;
      row.treeRoot = root.id;
      root.branches.push({ id: row.id, title: row.title, depth });
      for (const child of (children.get(row.id) ?? []).slice().reverse())
        pending.push({ row: child, depth: depth + 1 });
    }
  }
  return { rows, forks, archivedRows: archived };
};

/** A call parked at the approvals gate, as the activity graph carries it, oldest first. */
type ParkedCall = {
  readonly taskId: number;
  readonly conversationId: number;
  readonly card: ApprovalCard;
};

const parkedCalls = (activity: ActivityGraph | undefined): ParkedCall[] =>
  Object.values(activity?.tasks ?? {})
    .flatMap((task) =>
      task.approval === undefined
        ? []
        : [
            {
              taskId: task.id as number,
              conversationId: task.conversationId as number,
              card: task.approval,
            },
          ],
    )
    .toSorted((a, b) => a.taskId - b.taskId);

/**
 * What a card's heading says: a message is a draft that waits to be sent, a question waits for an answer, anything else
 * an action that waits.
 */
const approvalHeading = (card: ApprovalCard): string =>
  card.kind === "message"
    ? "Needs approval · Draft"
    : card.kind === "question"
      ? "Question"
      : card.kind === "settings"
        ? "Change Auto Review"
        : card.kind === "extension"
          ? "Needs approval · Extension"
          : "Needs approval";

/** What a Secure Form asks for, as its card and Needs you name it. */
const formTitle = (form: SecureFormSummary): string =>
  form.kind === "login" ? `Sign-in for ${form.host}` : form.label;

/**
 * The calls a person may answer from the list in one tap, as the card's Allow and Deny would: a question needs their
 * words, and an extension, a deletion, a payment or a change of the rules is read on its card first.
 */
const QUICK_KINDS: ReadonlySet<ApprovalCard["kind"]> = new Set(["message", "action", "rule"]);

/**
 * What waits for the person: the calls parked on their answer, then the Secure Forms a bot waits on. The work behind
 * each is stopped until they answer.
 */
const needsOf = (
  parked: readonly ParkedCall[],
  forms: readonly SecureFormSummary[],
): Result<"follow">["needs"] => [
  ...parked.map(({ taskId, conversationId, card }) => ({
    key: `a-${taskId}`,
    sentence: card.title,
    sub: approvalHeading(card),
    conversationId,
    searchText: `${card.title} ${card.action} ${card.target ?? ""}`.toLowerCase(),
    taskId,
    preview: card.body?.text ?? card.inputs[0]?.value ?? "",
    quick: QUICK_KINDS.has(card.kind),
    draft: card.kind === "message",
    at: card.askedAt ?? 0,
  })),
  ...forms.map((form) => ({
    key: `f-${form.id}`,
    sentence: formTitle(form),
    sub: "Secure form",
    conversationId: form.conversationId,
    searchText: `${formTitle(form)} ${form.host} secure form`.toLowerCase(),
    taskId: 0,
    preview: "",
    quick: false,
    draft: false,
    at: form.askedAt,
  })),
];

/**
 * The lines of the code a card asks the person to approve: whole, or as the change since they last approved it, each
 * line marked by its first character (`+`, `-`, ` `, `⋯`).
 */
const codeLines = (
  taskId: number,
  code: ApprovalCard["code"],
): Result<"follow">["decisions"][number]["code"] =>
  code === undefined
    ? []
    : code.text.split("\n").map((text, index) => ({
        key: `${taskId}-c${index}`,
        mark: code.diff ? text.slice(0, 1) : "",
        text,
      }));

/**
 * What a message card's filled button does to the draft, in a person's words: "Post comment", "Open pull request".
 * It never reads only "Send", so it is told apart from the composer's send just below it.
 */
const MESSAGE_VERBS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(pr|issue) comment\b/u, "Post comment"],
  [/\bpr review\b/u, "Post review"],
  [/\bpr create\b/u, "Open pull request"],
  [/\bissue create\b/u, "Open issue"],
  [/\brelease create\b/u, "Publish release"],
  [/\bgist create\b/u, "Create gist"],
  [/^send_email$/u, "Send email"],
  [/^post_message$/u, "Post message"],
];
const messageVerb = (action: string): string =>
  MESSAGE_VERBS.find(([pattern]) => pattern.test(action))?.[1] ?? "Post";

/** The card of a parked call: what it would do, its inputs, the message a person may edit, and its answers. */
const approvalDecision = ({ taskId, card }: ParkedCall): Result<"follow">["decisions"][number] => ({
  key: `a-${taskId}`,
  identity: `a-${taskId}`,
  title: card.title,
  taskId,
  heading: approvalHeading(card),
  inputs: card.inputs.map(({ label, value }, index) => ({
    key: `${taskId}-${index}`,
    label,
    value,
  })),
  codeLabel: card.code === undefined ? "" : card.code.diff ? "Changes" : "Code",
  code: codeLines(taskId, card.code),
  bodyLabel: card.body?.label ?? "",
  body: card.body?.text ?? "",
  editable: card.body !== undefined,
  question: card.kind === "question",
  offerAlways: card.offerAlways,
  allowLabel:
    card.kind === "message"
      ? messageVerb(card.action)
      : card.kind === "question"
        ? "Send"
        : card.kind === "extension"
          ? "Load"
          : card.offerAlways
            ? "Allow once"
            : "Allow",
  denyLabel: card.kind === "message" ? "Discard" : card.kind === "question" ? "Skip" : "Deny",
  expiresAt: card.expiresAt ?? 0,
});

/** The calls of the open conversation waiting for the person's OK: its work is stopped until they answer. */
const decisionsOf = (
  activeId: number,
  parked: readonly ParkedCall[],
): Result<"follow">["decisions"] =>
  parked.filter(({ conversationId }) => conversationId === activeId).map(approvalDecision);

/** A scheduled row's cadence: `Once`, `Every 2 weeks`, or a routine on chosen days, `Weekdays at 08:00`. */
const cadenceOf = ({ every, days, time }: ScheduledSummary): string =>
  days !== undefined && time !== undefined
    ? `${daysLabel(days)} at ${time}`
    : every === undefined
      ? "Once"
      : `Every ${every}`;

/**
 * The words that name a routine's timezone after its time, `Lisbon time` or `New York time`, shown when it is not the
 * viewer's own; empty for an instruction with no such time.
 */
const zoneOf = (timezone: string | undefined): string =>
  timezone === undefined
    ? ""
    : `${(timezone.split("/").at(-1) ?? timezone).replaceAll("_", " ")} time`;

/**
 * A routine's timezone as this host's own Intl spells it (`Asia/Calcutta` or `Asia/Kolkata`), so it compares with the
 * viewer's `time.timeZone` here rather than as the Worker spelled it; empty for an instruction with none.
 */
const canonicalZone = (timezone: string | undefined): string => {
  if (timezone === undefined) return "";
  try {
    return new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return timezone;
  }
};

/** How a run went, in the words its row shows: a failed run says why. */
const runLabelOf = (run: ScheduledRun): string =>
  run.outcome === "running"
    ? "Running"
    : run.outcome === "succeeded"
      ? "Succeeded"
      : run.reason === undefined || run.reason === ""
        ? "Failed"
        : `Failed: ${run.reason}`;

const snapshotOf = (runtime: Runtime | undefined): Result<"follow"> => {
  if (runtime === undefined) return emptyLive("connecting");
  const state = runtime.state;
  const activeId = state.activeConversationId ?? 0;
  const active = state.activeConversationId === undefined ? undefined : state.snapshots[activeId];
  const activity = buildActivity(state.activity);
  const parked = parkedCalls(state.activity);
  const activeSummary = state.conversations.find(({ id }) => id === state.activeConversationId);
  const { rows, forks, archivedRows } = homeOf(state);
  return {
    activeLabel:
      activeSummary === undefined ? "Conversation" : conversationLabel(activeSummary, false),
    activeTitle:
      activeId === ROOT_CONVERSATION_ID
        ? MAIN_BOT_NAME
        : activeSummary === undefined
          ? "Conversation"
          : conversationLabel(activeSummary, true),
    // A chat a person started: a conversation of the session that no task owns.
    chat:
      activeSummary !== undefined &&
      activeId !== ROOT_CONVERSATION_ID &&
      activeSummary.owner === undefined,
    computerUrl: computerUrl(runtime.scope, activeId === 0 ? ROOT_CONVERSATION_ID : activeId),
    computerBase: computerBase(runtime.scope),
    status: connectionOf(runtime),
    retryMs: retryDelay(runtime.failures),
    error: state.error ?? "",
    active: activeId,
    primaryBot: state.primaryBot,
    loaded: active !== undefined,
    ...transcriptView(active, runtime.username),
    needs: needsOf(parked, state.forms),
    rows,
    archivedRows,
    archivedCount: archivedRows.length,
    forks,
    decisions: decisionsOf(activeId, parked),
    ...composerLimits,
    draftText: state.draft?.text ?? "",
    draftQuoteAuthor: state.draft?.quoteAuthor ?? "",
    draftQuoteText: state.draft?.quoteText ?? "",
    draftConversation: state.draft?.conversationId ?? 0,
    draftImages: (state.draft?.images ?? []).map((image) => ({
      path: image.path,
      type: image.type,
      name: image.name,
      bytes: image.bytes,
    })),
    draftSeq: runtime.draftSeq,
    workspaceResetSeq: runtime.workspaceResetSeq,
    configKeys: state.config?.keys.join(", ") ?? "",
    configBy: state.config?.by ?? "",
    configSince: state.config?.at ?? 0,
    spendOn: state.spend?.poolUsd !== undefined,
    spendUsed: dollars(state.spend?.usedUsd ?? 0),
    spendPool: dollars(state.spend?.poolUsd ?? 0),
    spendLeft: dollars(Math.max(0, (state.spend?.poolUsd ?? 0) - (state.spend?.usedUsd ?? 0))),
    spendResetAt: state.spend?.resetAt ?? 0,
    activityLoaded: activity.loaded,
    work: activity.units.map((unit) => workOf(unit, state.conversations)),
    scheduled: state.scheduled.map((each) => ({
      id: each.id,
      title: each.title,
      nextAt: each.nextAt,
      cadence: cadenceOf(each),
      timezone: canonicalZone(each.timezone),
      zone: zoneOf(each.timezone === undefined ? undefined : canonicalZone(each.timezone)),
      paused: each.paused === true,
      routine: each.routine,
      conversation: each.conversationId ?? 0,
      instruction: each.instruction ?? each.title,
      runs: (each.runs ?? []).map((run) => ({
        id: run.id,
        at: run.at,
        outcome: run.outcome,
        label: runLabelOf(run),
      })),
    })),
    library: libraryView(state.library, origin, runtime.pageFrames),
    pageMessageLimit: MAX_PAGE_MESSAGE_CHARACTERS,
    forms: state.forms.map((form) => ({
      id: form.id,
      kind: form.kind,
      conversation: form.conversationId,
      label: form.label,
      reason: form.reason,
      host: form.host,
    })),
    pulseLabel: pulseOf(activity.units),
  };
};

const BAD_LINK = "not a conversation";

const ack = (ok: boolean, error = ""): Result<"submitPrompt"> => ({ ok, error });

/**
 * Gives up on a socket that stayed open and stopped answering. A half-open connection never closes, so a command the
 * app sent would wait forever and the composer would stay read-only; dropping it here hands the wait to the reconnect,
 * which replays what the outbox still holds. The close is counted as a failure, as any lost connection is, so the next
 * attempt waits a little longer.
 */
const dropConnection = (runtime: Runtime, attempt: number): void => {
  const socket = openSocket(runtime);
  runtime.connection = { kind: "lost" };
  runtime.pages.clear();
  runtime.probes.clear();
  runtime.acknowledgements.drop();
  if (runtime.countedAttempt !== attempt) {
    runtime.failures += 1;
    runtime.countedAttempt = attempt;
  }
  if (socket !== undefined) socket.close(4000, "The session stopped answering");
};

const stalledNow = (runtime: Runtime, attempt: number): Result<"watchdog"> => {
  dropConnection(runtime, attempt);
  return { stalled: true, retryMs: retryDelay(runtime.failures) };
};

const follow = (
  id: string,
  token: string,
  username: string,
  attempt: number,
  deepLink: string,
): Promise<Result<"follow">> => {
  const linked = conversationFromLink(deepLink === "" ? null : deepLink);
  const scope = id === "repo" ? "" : id;
  let runtime = runtimes.get(id);
  if (runtime === undefined) {
    runtime = newRuntime(linked ?? ROOT_CONVERSATION_ID, username, scope);
    runtimes.set(id, runtime);
  }
  const current = runtime;
  // Exact retires the previous workspace stream when follow changes scope. Settle its receipts here.
  if (followedRuntime !== current) followedRuntime?.acknowledgements.drop();
  followedRuntime = current;
  current.username = username;
  const query = new URLSearchParams({ username });
  if (token !== "") query.set("token", token);
  const from = current.windows.get(ROOT_CONVERSATION_ID)?.resume?.from;
  if (from !== undefined) query.set("fromEntryId", String(from));
  if (scope === "") query.set("resetId", current.workspaceResetId ?? "");
  return fetch(`${socketOrigin}${scopeApi(scope)}/sessions/repo?${query.toString()}`, {
    exactStream(event, socket) {
      if (event.type === "open" && socket !== undefined) {
        // Reopening the same workspace can replace a stream without its close event.
        current.acknowledgements.drop();
        current.pages.clear();
        current.pageFrames.resetConnection();
        current.generation = attempt;
        current.heard = false;
        current.connection = { kind: "open", socket };
        current.probes.clear();
        flushReports(current);
        current.conversationOpened = false;
        dispatch(current, { type: "clear-error" });
        return snapshotOf(current);
      }
      if (attempt < current.generation) return snapshotOf(current);
      if (event.type === "message" && socket !== undefined) {
        current.heard = true;
        flushReports(current);
        receive(current, socket, event.data);
        return snapshotOf(current);
      }
      if (event.type === "close" || event.type === "error") {
        const was = current.connection;
        current.pages.clear();
        current.pageFrames.resetConnection();
        current.probes.clear();
        current.acknowledgements.drop();
        const reason = event.type === "close" ? (event.reason ?? "") : "";
        const ended =
          was.kind === "open" && was.ending !== undefined
            ? was.ending
            : event.type === "close" &&
                reason !== REPOSITORY_RESET_CLOSE &&
                (terminalProtocolClose(event.code ?? 0) || signedOutClose(event.code ?? 0, reason))
              ? reason || DEFAULT_FAILURE
              : was.kind === "failed"
                ? was.message
                : undefined;
        if (ended !== undefined) {
          current.connection = { kind: "failed", message: ended };
          current.outbox.clear();
          dispatch(current, { type: "error", message: ended });
        } else {
          if (current.countedAttempt !== attempt) {
            current.failures += 1;
            current.countedAttempt = attempt;
          }
          current.connection = { kind: "lost" };
        }
        return snapshotOf(current);
      }
      return snapshotOf(current);
    },
  });
};

const commands = {
  send: (workspace: string, command: SendCommand) =>
    runtimes.get(workspace)?.acknowledgements.send(command) ?? disconnected(),
  confirm: (workspace: string, command: ConfirmedCommand) =>
    runtimes.get(workspace)?.acknowledgements.confirm(command) ?? Promise.resolve(disconnected()),
};

const sources: Sources = {
  ...workspacesSources,
  ...configSources,
  ...machineSources,
  ...hooksSources,
  ...computerSources,
  ...appsSources,
  ...devicesSources,
  ...imagesSources,
  ...routineSources(commands),
  ...librarySources((scope) => {
    const runtime = runtimes.get(scope);
    if (runtime === undefined) return undefined;
    return {
      acknowledgements: runtime.acknowledgements,
      submitPage: (conversationId, page, content) =>
        submitMessage(runtime, { conversationId, page, content }),
    };
  }),
  retryList: () => ack(true),
  confirmOpen: ([id, attempt]) => {
    const runtime = runtimes.get(id);
    if (
      runtime !== undefined &&
      openSocket(runtime) !== undefined &&
      runtime.generation === attempt
    )
      runtime.failures = 0;
    return ack(true);
  },
  abandon: ([id, attempt]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return { retryMs: retryDelay(0) };
    // An open socket that never said anything is given up on rather than kept: the app opens another, and this one
    // goes, so a network that stopped delivering does not leave two connections behind.
    if (runtime.generation === attempt && !runtime.heard)
      openSocket(runtime)?.close(3000, "The session said nothing");
    if (runtime.countedAttempt !== attempt) {
      runtime.failures += 1;
      currentAttemptCounted(runtime, attempt);
    }
    return { retryMs: retryDelay(runtime.failures) };
  },
  // The app's own liveness check. A probe asks the session for one entry, a round trip it must answer: the socket
  // that stays open and skips the answer is a half-open one, and a submission that waited too long means the same.
  watchdog: ([id, attempt, probe]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return { stalled: false, retryMs: 0 };
    const socket = openSocket(runtime);
    if (socket === undefined || !probe || runtime.probes.size > 0)
      return stalledNow(runtime, attempt);
    const requestId = crypto.randomUUID();
    runtime.probes.add(requestId);
    socket.send(
      JSON.stringify({
        type: "conversation.entries",
        requestId,
        conversationId: runtime.state.activeConversationId ?? ROOT_CONVERSATION_ID,
        order: "descending",
        limit: 1,
      } satisfies ClientCommand),
    );
    return { stalled: false, retryMs: 0 };
  },
  follow: ([id, token, username, attempt, deepLink]) =>
    follow(id, token, username, attempt, deepLink),
  submitPrompt: async (
    [id, conversationId, content, shots, quoteAuthor, quoteText],
    _store,
    storage,
  ) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const refuse = (message: string): Result<"submitPrompt"> => {
      dispatch(runtime, { type: "error", message });
      return ack(false, message);
    };
    if (content.trim().length === 0 && shots.length === 0)
      return refuse("A message must contain text or an image");
    // A quoted reply is one message: the marked quote opens the person's words, so the entry, its queue and the agent's
    // turn carry it with them and it needs no store of its own.
    const prompt =
      quoteAuthor === "" || quoteText === ""
        ? content
        : quotedReply({ author: quoteAuthor, text: quoteText }, content);
    if (prompt.length > MAX_PROMPT_CHARACTERS)
      return refuse(`A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`);
    if (shots.length > MAX_IMAGES_PER_MESSAGE) return refuse(IMAGE_REFUSALS.count);
    const images: PromptImage[] = [];
    let total = 0;
    for (const shot of shots) {
      const kind = imageType(shot.type);
      if (kind === undefined) return refuse(IMAGE_REFUSALS.type);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await storage.fs.readFile(shot.path));
      } catch {
        return refuse("That image could not be read.");
      }
      if (bytes.length > MAX_IMAGE_BYTES) return refuse(IMAGE_REFUSALS.size);
      total += bytes.length;
      if (total > MAX_MESSAGE_IMAGE_BYTES) return refuse(IMAGE_REFUSALS.total);
      images.push({ type: kind, data: toBase64(bytes) });
    }
    if (runtime.outbox.has("prompt.submit"))
      return ack(false, "A prompt submission is already pending");
    return submitMessage(runtime, {
      conversationId,
      content: prompt,
      ...(images.length === 0 ? {} : { images }),
    });
  },
  /**
   * Sends a recorded voice note: the file goes from disk as the request's body, never through JavaScript, to the
   * Worker, which transcribes it and admits the transcript as the person's message. Its request id is made here once,
   * so the Worker admits it once. The answer is the Worker's own words when it refuses.
   */
  sendVoiceNote: async ([
    ,
    token,
    scope,
    conversationId,
    username,
    path,
    mimeType,
    duration,
    size,
  ]) => {
    const type = voiceType(mimeType);
    if (type === undefined) return { ok: false, error: VOICE_REFUSALS.type };
    // Refused here rather than after an upload the Worker would refuse anyway.
    if (size > MAX_VOICE_BYTES) return { ok: false, error: VOICE_REFUSALS.size };
    const query = new URLSearchParams({
      conversationId: String(conversationId),
      requestId: crypto.randomUUID(),
      durationMs: String(Math.max(0, Math.round(duration))),
      username,
    });
    try {
      const response = await fetch(`${origin}${scopeApi(scope)}/voice-notes?${query.toString()}`, {
        method: "POST",
        headers: { ...authorized(token), "Content-Type": type },
        redirect: "error",
        exactBodyFrom: path,
      } as RequestInit);
      const body: unknown = await response.json().catch(() => null);
      const error =
        typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "string"
          ? body.error
          : "";
      if (response.status === 413) return { ok: false, error: VOICE_REFUSALS.size };
      return response.ok
        ? { ok: true, error: "" }
        : { ok: false, error: error || VOICE_REFUSALS.failed };
    } catch {
      return { ok: false, error: "The voice note was not sent: the connection failed." };
    }
  },
  /**
   * What the person is writing, kept on the session so a reload, another device or tomorrow finds it. The answer says
   * only that the frame left: the draft itself comes back in that person's own snapshot.
   */
  saveDraft: ([id, conversationId, text, quoteAuthor, quoteText, shots, key]) => ({
    ok: commands.send(id, {
      type: "draft.save",
      draft: {
        text,
        quoteAuthor,
        quoteText,
        conversationId,
        images: shots.map(({ path, type, name, bytes }) => ({ path, type, name, bytes })),
      },
    }).ok,
    key,
  }),
  clearDraft: ([id, conversationId]) => commands.send(id, { type: "draft.clear", conversationId }),
  /**
   * A person's answer to a call parked at the approvals gate. `edited` says the card's message was changed, and the
   * changed words go with the answer; the card leaves once the session's graph no longer holds the call.
   */
  decideApproval: ([id, taskId, decision, body, edited]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return Promise.resolve(ack(false, "The session is not connected"));
    if (decision !== "allow" && decision !== "always" && decision !== "deny")
      return Promise.resolve(ack(false, "That is not an answer this card offers"));
    return commands.confirm(id, {
      type: "approval.decide",
      taskId,
      decision,
      ...(edited && decision !== "deny" ? { body } : {}),
    });
  },
  setTyping: ([id, conversationId, typing]) => {
    const runtime = runtimes.get(id);
    const socket = runtime === undefined ? undefined : openSocket(runtime);
    if (socket !== undefined) {
      socket.send(
        JSON.stringify({
          type: "presence.typing",
          conversationId,
          typing,
        } satisfies ClientCommand),
      );
    }
    return ack(true);
  },
  openConversation: ([id, conversationId]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    runtime.selectedConversation = conversationId;
    dispatch(runtime, { type: "select", conversationId });
    const sent = sendFrame(runtime, openCommand(runtime, conversationId));
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  openRoutedConversation: ([id, routed]) => {
    const conversationId = conversationFromLink(routed);
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (conversationId === undefined) return ack(false, BAD_LINK);
    if (
      runtime.conversationOpened &&
      !runtime.state.conversations.some(({ id: listed }) => listed === conversationId)
    ) {
      return ack(false, BAD_LINK);
    }
    runtime.selectedConversation = conversationId;
    dispatch(runtime, { type: "select", conversationId });
    const sent = sendFrame(runtime, openCommand(runtime, conversationId));
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  loadEarlier: ([id, conversationId]) => {
    const runtime = runtimes.get(id);
    const range = runtime?.windows.get(conversationId)?.earlierRequest();
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (range === undefined) return ack(true);
    const sent = requestPage(runtime, conversationId, range);
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  fillGap: ([id, conversationId, after]) => {
    const runtime = runtimes.get(id);
    const window = runtime?.windows.get(conversationId);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const gap = runtime.state.snapshots[conversationId]?.gaps.find((each) => each.after === after);
    const step = gap === undefined ? undefined : window?.gapRequest(gap);
    if (step === undefined) return ack(true);
    const sent = requestPage(runtime, conversationId, step);
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  ensureEntry: ([id, conversationId, entryId]) => {
    const done = (ok: boolean, exhausted: boolean, error = ""): Result<"ensureEntry"> => ({
      target: { scope: id, conversation: conversationId, entry: entryId },
      ok,
      exhausted,
      error,
    });
    const runtime = runtimes.get(id);
    if (runtime === undefined) return done(false, true, "The session is not connected");
    const snapshot = runtime.state.snapshots[conversationId];
    if (snapshot?.entries.some((entry) => entry.id === entryId)) return done(true, false);
    const window = runtime.windows.get(conversationId);
    const gap = snapshot?.gaps.find((each) => each.after < entryId && entryId < each.upTo);
    if (gap !== undefined) {
      const step = window?.gapRequest(gap);
      if (step !== undefined) {
        const sent = requestPage(runtime, conversationId, step);
        return done(sent, false, sent ? "" : (runtime.state.error ?? ""));
      }
    }
    const earlier = window?.earlierRequest();
    if (
      earlier !== undefined &&
      (earlier.query.maxEntryId === undefined || entryId <= earlier.query.maxEntryId)
    ) {
      const sent = requestPage(runtime, conversationId, earlier);
      return done(sent, false, sent ? "" : (runtime.state.error ?? ""));
    }
    return done(true, true);
  },
  ...conversationSources((scope) => {
    const runtime = runtimes.get(scope);
    return (
      runtime && {
        acknowledgements: runtime.acknowledgements,
        error: () => runtime.state.error,
      }
    );
  }),
  ...approvalRulesSources((scope) => {
    const runtime = runtimes.get(scope);
    return (
      runtime && {
        request: (command) => runtime.acknowledgements.request(command),
        error: () => runtime.state.error,
      }
    );
  }),
  ...searchSources((scope) => {
    const runtime = runtimes.get(scope);
    return (
      runtime && {
        acknowledgements: runtime.acknowledgements,
        error: () => runtime.state.error,
        rows: () => homeOf(runtime.state).rows,
      }
    );
  }),
};

function currentAttemptCounted(runtime: Runtime, attempt: number): void {
  runtime.countedAttempt = attempt;
}

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
