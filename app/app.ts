// The repository session's data: the sessions API (which lists the one session, or none), and its socket read through the shared
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox, work capsules, and protocol.
import { spawn } from "@exact/child-process";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { CommandOutbox, type RetriableCommand } from "./shared/client/command-outbox.ts";
import { buildActivity, type ActivityUnit } from "./shared/client/activity-tree.ts";
import { conversationFromLink } from "./shared/client/conversation-link.ts";
import { frameSource } from "./shared/client/page-frame.ts";
import { parseQuotedReply, quotedReply, type QuotedMessage } from "./shared/client/quote.ts";
import {
  initialSessionState,
  sessionReducer,
  type ConversationSnapshot,
  type SessionAction,
  type SessionState,
} from "./shared/client/session-state.ts";
import {
  carriesWords,
  isRelay,
  splitParagraphs,
  transcriptRows,
} from "./shared/client/transcript-rows.ts";
import { TranscriptRanges, type TranscriptRead } from "@earendil-works/pi-durable/transcript";
import {
  activePhraseOf,
  type CapsuleToolInput,
  stepPlace,
  stepVerb,
  summarizeWorkCapsule,
  toolTarget,
} from "./shared/client/work-capsules.ts";
import { plainText } from "./shared/said.ts";
import {
  IMAGE_REFUSALS,
  MAX_ENTRY_PAGE,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  MAX_PAGE_MESSAGE_CHARACTERS,
  MAX_PROMPT_CHARACTERS,
  MAX_SEARCH_TERM_CHARACTERS,
  MAX_VOICE_BYTES,
  ROOT_CONVERSATION_ID,
  DEVICE_SIGNED_OUT,
  REPOSITORY_RESET_CLOSE,
  MAIN_BOT_NAME,
  MAIN_BOT_PICTURE,
  daysLabel,
  defaultBotPicture,
  isBotPicture,
  VOICE_REFUSALS,
  voiceLength,
  voiceType,
  parseServerEventEnvelope,
  type ActivityGraph,
  type ApprovalCard,
  type ApprovalRuleSummary,
  type ApprovalRulesChange,
  type ApprovalRulesSummary,
  type ChatManageAction,
  type ClientCommand,
  type ConversationSummary,
  type PromptImage,
  type ScheduledRun,
  type ScheduledSummary,
  type SearchMatch,
  type SecureFormSummary,
} from "./shared/protocol.ts";
import type { Answer, Result, Sources, StreamSocket } from "./app.contract.d.ts";
import { appsSources } from "./data/apps.ts";
import { authorized, recordOf, scopeApi, useOrigin } from "./data/http.ts";
import { computerSources, computerBase, computerUrl } from "./data/computer.ts";
import { configSources, dollars } from "./data/config.ts";
import { devicesSources } from "./data/devices.ts";
import { hooksSources } from "./data/hooks.ts";
import { imagesSources, imageType, photosOf, toBase64 } from "./data/images.ts";
import { machineSources } from "./data/machine.ts";
import { replyBlocks } from "./data/reply.ts";
import { workspacesSources } from "./data/workspaces.ts";

const origin = import.meta.env.FIXTURE_URL ?? "https://backend.invalid";
useOrigin(origin);
const socketOrigin = origin.replace(/^http/, "ws");
const socketGrant = import.meta.env.FIXTURE_SOCKET_URL ?? "wss://backend.invalid";
const BUILD: string = import.meta.env.APP_BUILD ?? "unnamed";
// The microphone records a voice note into app:/tmp, which the upload reads from disk (src/voice-route.ts). On a Mac the
// app starts the laptop connector under Node from the person's PATH (`connectLaptop`).
export const grants = `net.fetch ${origin}\nnet.websocket ${socketGrant}\nfs.read app:/tmp\nfs.write app:/tmp\nfs.read app:/data\nfs.write app:/data\ndevice.microphone purpose.microphone\nprocess.spawn path:node`;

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
  searches: Map<string, { term: string; settle: (found: Found) => void }>;
  chats: Map<string, { settle: (made: Made) => void }>;
  /**
   * The chat management, and the approval answers, a person asked for, by request id, until the Worker answers or the
   * socket drops.
   */
  manages: Map<string, { settle: (managed: Managed) => void }>;
  /** Reads and changes of the approval rules a person asked for, by request id, until the Worker answers. */
  rules: Map<string, (answered: RulesView) => void>;
  forks: Map<string, (forked: Result<"forkMessage">) => void>;
  /**
   * The grants embedded pages are framed from, by `<item>@<version>`, oldest first, as the session answered
   * `library.grant` on its socket. A frame draws only from one of these, never from `/api/pages/<id>`: a native app has
   * no Access cookie for that path, and a frame carries no device token. The last one is what a frame drawn now takes. A
   * frame already open keeps its own grant until that one runs low, then steps to the grant minted at the first
   * reconnect after that, so each frame renews on its own grant's clock and later reconnects leave it loaded (EmbedFrame
   * in app.contract, `frameSource` in src/client/page-frame.ts).
   */
  frames: Map<string, FrameGrants>;
  /** The `library.grant` requests the open socket has not answered, by request id: the frame each one is for. */
  framing: Map<string, string>;
  /** The frames whose grant the open socket was asked for: each connection asks once more, so a grant stays fresh. */
  framed: Set<string>;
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

const newRuntime = (conversation: number, username: string, scope: string): Runtime => ({
  scope,
  state: initialSessionState,
  views: new Map(),
  windows: new Map(),
  pages: new Map(),
  searches: new Map(),
  chats: new Map(),
  manages: new Map(),
  rules: new Map(),
  forks: new Map(),
  frames: new Map(),
  framing: new Map(),
  framed: new Set(),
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
});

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

const sendRetriable = (
  runtime: Runtime,
  command: RetriableCommand,
  complete?: (accepted: boolean) => void,
): boolean => {
  runtime.outbox.enqueue(command, complete);
  if (sendFrame(runtime, command)) return true;
  runtime.outbox.cancel(command.requestId);
  return false;
};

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

/** A revision's grants, oldest first, and where a frame drawn from each draws from now, worked out as each one comes. */
type FrameGrants = {
  readonly grants: readonly string[];
  readonly steps: { readonly drawn: string; readonly src: string }[];
};

const frameGrants = (grants: readonly string[]): FrameGrants => ({
  grants,
  steps: grants.map((drawn) => ({
    drawn: `${origin}${drawn}`,
    src: `${origin}${frameSource(grants, drawn)}`,
  })),
});

const frameKey = (item: { readonly id: string; readonly version: number }): string =>
  `${item.id}@${item.version}`;

/**
 * Where a frame of an embedded page draws from: a frame drawn now from its revision's newest grant on the backend, or ""
 * until the session answers; an open frame drawn from an earlier grant from the `src` of its step (src/client/page-frame.ts).
 */
const frameOf = (
  runtime: Runtime,
  item: SessionState["library"][number],
): {
  readonly frame: string;
  readonly frameSteps: { readonly drawn: string; readonly src: string }[];
} => {
  const held =
    item.kind === "page" && item.embed === true ? runtime.frames.get(frameKey(item)) : undefined;
  const newest = held?.grants.at(-1);
  if (held === undefined || newest === undefined) return { frame: "", frameSteps: [] };
  return { frame: `${origin}${newest}`, frameSteps: held.steps };
};

/**
 * Asks the session, on its socket, for the grant of each embedded page's revision this connection has not asked for. A
 * republished page is a new revision, so its frames draw the new snapshot; a revision the Library no longer lists is
 * forgotten. A grant opens its page for 12 hours (src/pages.ts, `GRANT_TTL_MS`), so each connection asks again, and a
 * frame drawn after a reconnect opens.
 */
const askFrames = (runtime: Runtime, socket: StreamSocket): void => {
  const wanted = new Set<string>();
  for (const item of runtime.state.library) {
    if (item.kind !== "page" || item.embed !== true) continue;
    const key = frameKey(item);
    wanted.add(key);
    if (runtime.framed.has(key)) continue;
    const requestId = crypto.randomUUID();
    const command: ClientCommand = { type: "library.grant", requestId, itemId: item.id };
    runtime.framing.set(requestId, key);
    runtime.framed.add(key);
    socket.send(JSON.stringify(command));
  }
  for (const key of runtime.frames.keys()) if (!wanted.has(key)) runtime.frames.delete(key);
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
  if (parsed.type === "command.result" && parsed.command === "session.search") {
    const asked = runtime.searches.get(parsed.requestId);
    runtime.searches.delete(parsed.requestId);
    if (asked === undefined) return;
    asked.settle(
      parsed.ok
        ? foundOf(runtime, asked.term, parsed.matches, parsed.truncated === true)
        : { term: asked.term, error: parsed.error.message, truncated: false, results: [] },
    );
    return;
  }
  if (parsed.type === "command.result" && parsed.command === "conversation.create") {
    const pending = runtime.chats.get(parsed.requestId);
    runtime.chats.delete(parsed.requestId);
    if (pending === undefined) return;
    pending.settle(
      parsed.ok
        ? { ok: true, conversationId: parsed.conversationId ?? 0, error: "" }
        : { ok: false, conversationId: 0, error: parsed.error.message },
    );
    return;
  }
  if (
    parsed.type === "command.result" &&
    (parsed.command === "conversation.manage" ||
      parsed.command === "approval.decide" ||
      parsed.command === "schedule.test")
  ) {
    const pending = runtime.manages.get(parsed.requestId);
    runtime.manages.delete(parsed.requestId);
    if (pending === undefined) return;
    pending.settle(
      parsed.ok ? { ok: true, error: "" } : { ok: false, error: parsed.error.message },
    );
    return;
  }
  if (parsed.type === "command.result" && parsed.command === "approval.rules") {
    const settle = runtime.rules.get(parsed.requestId);
    runtime.rules.delete(parsed.requestId);
    if (settle === undefined) return;
    settle(
      parsed.ok
        ? rulesViewOf(parsed.rules)
        : {
            ...rulesRefused(parsed.error.message),
            confirm: parsed.error.code === "confirm",
          },
    );
    return;
  }
  if (parsed.type === "command.result" && parsed.command === "library.grant") {
    const key = runtime.framing.get(parsed.requestId);
    runtime.framing.delete(parsed.requestId);
    // A page the Library no longer holds has no grant, and its frame is not drawn.
    if (key !== undefined && parsed.ok) {
      const grants = runtime.frames.get(key)?.grants ?? [];
      if (!grants.includes(parsed.grant))
        runtime.frames.set(key, frameGrants([...grants, parsed.grant]));
    }
    return;
  }
  if (parsed.type === "command.result" && parsed.command === "fork.submit") {
    const settle = runtime.forks.get(parsed.requestId);
    runtime.forks.delete(parsed.requestId);
    if (settle === undefined) return;
    if (!parsed.ok) {
      // The server's refusal is the app's own error line: a fork that cannot be made says why.
      dispatch(runtime, { type: "error", message: parsed.error.message });
      settle({ ok: false, conversationId: 0, error: parsed.error.message });
      return;
    }
    settle({ ok: true, conversationId: parsed.conversationId ?? 0, error: "" });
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
    askFrames(runtime, socket);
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

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

const compactionLabel = (compactions: ConversationSnapshot["compactions"]): string =>
  compactions.length === 0
    ? ""
    : compactions.some(({ blocking }) => blocking)
      ? "Compacting context before responding…"
      : "Compacting context in the background…";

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

const emptyLive = (status: string): Result<"follow"> => ({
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
  forms: [],
  pulseLabel: "",
});

const firstLine = (text: string, limit = 90): string => (text.split("\n")[0] ?? "").slice(0, limit);

const initialChar = (name: string): string => {
  const clean = name.trim();
  return clean === "" ? "•" : clean.slice(0, 1).toUpperCase();
};

const linesOf = (prefix: string, paragraphs: readonly string[]) =>
  paragraphs.map((text, idx) => ({ key: `${prefix}-${idx}`, idx, text }));

const clipped = (words: string, limit = 120): string => {
  const line = words.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit).trimEnd()}…` : line;
};

const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;
const HOST_REPORT = /^\[((?:subagent|superagent) [^\]\n]{0,200})\]\s*/;

const eventOf = (
  label: string,
  said: string,
): { label: string; tone: "ready" | "failed" | ""; text: string; url: string } => {
  const ready = /^ready for review:\s*(https?:\/\/\S+)$/.exec(said);
  if (ready !== null) {
    return { label, tone: "ready", text: "Ready for review", url: ready[1] ?? "" };
  }
  const failed = /^failed:\s*/.exec(said);
  if (failed !== null)
    return { label, tone: "failed", text: said.slice(failed[0].length), url: "" };
  return { label, tone: "", text: said, url: "" };
};

type Found = Result<"searchSession">;

const failSearches = (runtime: Runtime): void => {
  for (const { term, settle } of runtime.searches.values()) {
    settle({ term, error: "The session is not connected", truncated: false, results: [] });
  }
  runtime.searches.clear();
};

/** A chat asked for on a socket that dropped is not made: the person taps again once it is back. */
const failChats = (runtime: Runtime): void => {
  for (const { settle } of runtime.chats.values()) {
    settle({ ok: false, conversationId: 0, error: "The session is not connected" });
  }
  runtime.chats.clear();
  // A change to a chat that a dropped socket carried is not made either: the app says so rather than showing it as done.
  for (const { settle } of runtime.manages.values()) {
    settle({ ok: false, error: "The session is not connected" });
  }
  runtime.manages.clear();
  for (const settle of runtime.rules.values()) settle(rulesRefused("The session is not connected"));
  runtime.rules.clear();
};

/** Settles every fork waiting for an answer with the reason it got none: a lost socket answers none of them. */
const failForks = (runtime: Runtime, reason: string): void => {
  for (const settle of runtime.forks.values())
    settle({ ok: false, conversationId: 0, error: reason });
  runtime.forks.clear();
};

const plainMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]()#+!|<>~&-]/g, "\\$&");

const boldTerm = (snippet: string, term: string): string => {
  const needle = term.trim().toLowerCase();
  const index = needle === "" ? -1 : snippet.toLowerCase().indexOf(needle);
  if (index === -1) return plainMarkdown(snippet);
  const end = index + needle.length;
  return `${plainMarkdown(snippet.slice(0, index))}**${plainMarkdown(snippet.slice(index, end))}**${plainMarkdown(snippet.slice(end))}`;
};

const foundOf = (
  runtime: Runtime,
  term: string,
  matches: readonly SearchMatch[],
  truncated: boolean,
): Found => {
  const state = runtime.state;
  const { rows } = homeOf(state);
  const namedMap = new Map(rows.map((row) => [row.id, row]));
  return {
    term,
    error: "",
    truncated,
    results: matches.map((match) => {
      const row = namedMap.get(match.conversationId);
      const snippet = boldTerm(match.snippet.replace(/\s+/g, " ").trim(), term);
      return {
        key: `${match.conversationId}-${match.entryId}`,
        conversationId: match.conversationId,
        entryId: match.entryId,
        title: row?.title ?? `Conversation ${match.conversationId}`,
        kind: row?.kind ?? "chat",
        who: match.role === "assistant" ? "Agent" : (match.author ?? "Agent's work"),
        snippet,
        at: match.at,
      };
    }),
  };
};

/** A person's words without the quote they answer: the quote a message opens with, and its remaining paragraphs. */
const withoutQuote = (
  paragraphs: readonly string[],
): { quote: QuotedMessage | undefined; paragraphs: string[] } => {
  const quote = parseQuotedReply(paragraphs[0] ?? "");
  return quote === undefined
    ? { quote, paragraphs: [...paragraphs] }
    : {
        quote,
        paragraphs: paragraphs.slice(1).filter((paragraph) => paragraph !== ""),
      };
};

const queuedOf = (
  active: ConversationSnapshot | undefined,
  who: string,
): Result<"follow">["queued"] =>
  (active?.queued ?? []).map(({ submissionId, text, images }) => {
    const speaker = SPEAKER.exec(text);
    const author = speaker?.[1] ?? who;
    const key = String(submissionId);
    const spoken = withoutQuote(
      splitParagraphs(speaker === null ? text : text.slice(speaker[0].length)),
    );
    return {
      key,
      author,
      initial: initialChar(author),
      mine: author === who,
      quoteAuthor: spoken.quote?.author ?? "",
      quoteText: spoken.quote?.text ?? "",
      lines: linesOf(`q-${key}`, spoken.paragraphs),
      photos: photosOf(`q-${key}`, images),
    };
  });

/** A span as plain time, to the unit a person reads: "42 s", "13 min", "1 h 6 min". Never raw milliseconds. */
const durationLabel = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
};

/**
 * Why a turn failed, after the footer's one red word "Failed": what happened and what the person can do, in the
 * product's own voice. A provider's error is read for the few causes a person acts on (usage ran out, the provider
 * refused the key, it was busy), and the model is never named. The raw text stays one tap inside the turn's
 * disclosure, so the footer never shouts a provider's error at a reader.
 */
const FAILURE_LINES: ReadonlyArray<readonly [RegExp, string]> = [
  [/quota|insufficient|billing|credit|usage limit/iu, "out of usage for now"],
  [/\b429\b|rate.?limit|too many requests/iu, "too many requests at once"],
  [
    /\b40[13]\b|unauthori[sz]ed|forbidden|api key|invalid.*key/iu,
    "the provider refused the workspace's key",
  ],
  [/overloaded|\b5\d\d\b|unavailable|timed? ?out/iu, "the provider was busy"],
];
const HEAD_LINES: Readonly<Record<string, string>> = {
  "The model request failed": "no answer came back",
  "No model is available": "no model is set up for this workspace",
  "The run was aborted": "it was stopped",
  "The server stopped while the model was answering": "the server restarted mid-answer",
};
const failureHeadline = (message: string): string => {
  const split = message.indexOf(": ");
  const head = (split === -1 ? message : message.slice(0, split)).trim();
  const detail = split === -1 ? "" : message.slice(split + 2);
  const known = FAILURE_LINES.find(([pattern]) => pattern.test(detail));
  if (known !== undefined) return known[1];
  const line = HEAD_LINES[head] ?? head;
  return `${line.charAt(0).toLowerCase()}${line.slice(1)}`;
};

const messagesOf = (
  active: ConversationSnapshot | undefined,
  who: string,
  failure: { readonly taskId: number; readonly kind: string; readonly message: string } | undefined,
): {
  messages: Result<"follow">["entries"];
  gapEnd: number;
  runningTurn: number;
  runningVerb: string;
} => {
  const gaps = active?.gaps ?? [];
  const rows = transcriptRows(active?.entries ?? [], active?.tools ?? [], active?.live != null, {
    now: 0,
    formatTimes: false,
    gaps,
  });
  const messages: Result<"follow">["entries"] = [];
  let next = 0;
  let before = 0;
  // The turn the person's last input opened, and what its entries did: the footer's label is built from these.
  let turnId = 0;
  const turnWork = new Map<number, CapsuleToolInput[]>();
  // Each row's own work, step by step, as its capsule draws it.
  const rowWork = new Map<number, CapsuleToolInput[]>();
  const turnDrawn = new Set<number>();
  // What the person asked to open each turn, so a failed turn can be asked again as it was.
  const turnAsked = new Map<number, string>();
  // A failure the run reported belongs to the turn it stopped: the last one, whose footer carries it.
  const failingTurn =
    failure === undefined ? 0 : (rows.findLast((row) => row.turn !== undefined)?.turn?.number ?? 0);
  for (const row of rows) {
    const gap = gaps[next];
    const gapBefore = gap !== undefined && gap.after < row.id ? gap.after : 0;
    if (gapBefore !== 0) next += 1;
    let paragraphs = [...row.paragraphs];
    let author = "";
    let quoteAuthor = "";
    let quoteText = "";
    let role: string = row.role;
    let label = row.label;
    let detail = row.detail;
    let url = "";
    if (row.role === "failure") {
      role = "note";
      detail = "failed";
    }
    // A person's answer to an approval card: a quiet stamp of Allowed, Always allowed or Denied, and what was decided.
    if (row.decided !== undefined) {
      role = "decided";
      label =
        row.decided.decision === "denied"
          ? "Denied"
          : row.decided.decision === "always"
            ? "Always allowed"
            : "Allowed";
      detail = row.decided.title;
      paragraphs = [];
    }
    if (row.role === "user" && paragraphs[0] !== undefined) {
      const spoken = SPEAKER.exec(paragraphs[0]);
      const reported = spoken === null ? HOST_REPORT.exec(paragraphs[0]) : null;
      if (spoken !== null) {
        author = spoken[1] ?? "";
        paragraphs[0] = paragraphs[0].slice(spoken[0].length);
        paragraphs = paragraphs.filter((paragraph) => paragraph !== "");
      } else if (reported !== null) {
        role = "note";
        const event = eventOf(reported[1] ?? "", paragraphs[0].slice(reported[0].length));
        label = event.label;
        detail = event.tone;
        url = event.url;
        paragraphs = [event.text, ...paragraphs.slice(1)].filter((paragraph) => paragraph !== "");
      }
    }
    if (role === "user") {
      const spoken = withoutQuote(paragraphs);
      if (spoken.quote !== undefined) {
        quoteAuthor = spoken.quote.author;
        quoteText = spoken.quote.text;
        paragraphs = spoken.paragraphs;
      }
    }
    const relayStrings: string[] = [];
    // The bot handed the person the browser's screen: the row offers Take over, with what to do there.
    let takeOver: string | undefined;
    // The triggers the bot made: each one's URL, and the key and email address its result's details carry for the person
    // alone.
    const triggers: Result<"follow">["entries"][number]["triggers"] = [];
    const connectCards: Result<"follow">["entries"][number]["connectCards"] = [];
    // The pages the bot published to show here: each draws inside the row, from the Library, while it is still embedded.
    const embeds: Result<"follow">["entries"][number]["embeds"] = [];
    const capsuleInputs: Array<{
      name: string;
      status: (typeof row.executions)[number]["status"];
      args: Record<string, unknown>;
    }> = [];
    // A person's input opens a turn: everything drawn after it belongs to the same footer.
    if (row.turnStart === true) turnId = row.id;
    const tools: Result<"follow">["entries"][number]["tools"] = [];
    for (const execution of row.executions) {
      const {
        time: _time,
        paragraphs: outParagraphs,
        diagnostics: execDiags,
        images: shown,
        ...rest
      } = execution;
      const args = recordOf(execution.args);
      if (isRelay(execution)) {
        relayStrings.push("subagent");
        continue;
      }
      if (execution.name === TAKE_OVER_TOOL && execution.status === "completed")
        takeOver ??= typeof args.reason === "string" ? args.reason : "";
      if (execution.name === CREATE_TRIGGER_TOOL && execution.status === "completed") {
        const made = recordOf(execution.details);
        if (typeof made.url === "string" && typeof made.key === "string" && made.key !== "")
          triggers.push({
            card: `${row.id}-${triggers.length}`,
            url: made.url,
            key: made.key,
            email: typeof made.email === "string" ? made.email : "",
          });
      }
      if (execution.name === PUBLISH_PAGE_TOOL && execution.status === "completed") {
        const published = recordOf(execution.details);
        if (
          published.embed === true &&
          typeof published.id === "string" &&
          !embeds.some(({ item }) => item === published.id)
        )
          embeds.push({ card: `${row.id}-${embeds.length}`, item: published.id });
      }
      if (execution.name === "request_app" && execution.status === "completed") {
        const requested = recordOf(execution.details);
        if (
          typeof requested.app === "string" &&
          /^[a-z][a-z0-9_-]{0,19}$/u.test(requested.app) &&
          typeof requested.title === "string" &&
          typeof requested.line === "string"
        ) {
          if (!connectCards.some(({ app }) => app === requested.app)) {
            connectCards.push({ app: requested.app, title: requested.title, line: requested.line });
          }
          // The card itself is this tool's visible result.
          continue;
        }
      }
      const idx = tools.length;
      const summary = toolTarget(args);
      const reason = firstLine(outParagraphs[0] ?? execDiags[0]?.message ?? "");
      capsuleInputs.push({ name: execution.name, status: execution.status, args });
      tools.push({
        ...rest,
        key: `${row.id}-${idx}-${execution.callId}`,
        idx,
        verb: stepVerb(execution.name, execution.status, summary),
        // Where it ran, once the turn's work is read: a laptop's step names its machine.
        where: "",
        lines: linesOf(`t-${row.id}-${idx}`, outParagraphs),
        photos: photosOf(`t-${row.id}-${idx}`, shown),
        diagnostics: execDiags.map((d, dIdx) => ({ key: `${dIdx}`, ...d })),
        summary,
        reason: execution.status === "failed" ? reason : "",
      });
    }
    turnWork.set(turnId, [...(turnWork.get(turnId) ?? []), ...capsuleInputs]);
    rowWork.set(row.id, capsuleInputs);
    // A row that stays readable and draws a capsule already tells the turn's work: the footer would repeat it.
    if (capsuleInputs.length > 0 && (carriesWords(row) || row.turn !== undefined))
      turnDrawn.add(turnId);
    const turn = row.turn;
    const turnFailure = turn !== undefined && turn.number === failingTurn ? failure : undefined;
    const toolsRunning = tools.some(({ status }) => status === "running" || status === "waiting");
    const toolsFailed = tools.some(({ status }) => status === "failed");
    const prevAt = before;
    if (row.at !== 0) before = row.at;
    // A fork of a message takes the history up to it: a tool result, a tool call alone, or a line the host wrote has
    // no message of its own to fork.
    const forkable =
      row.id > 0 &&
      (role === "user" || role === "assistant") &&
      label !== "" &&
      detail !== "Tool request";
    if (role === "user" && row.turnStart === true) turnAsked.set(turnId, paragraphs.join("\n\n"));
    messages.push({
      id: row.id,
      entryIds: [...row.entryIds],
      role,
      label,
      detail,
      text: row.text,
      quoteAuthor,
      quoteText,
      lines: linesOf(`m-${row.id}`, paragraphs),
      blocks: role === "assistant" ? replyBlocks(row.text, paragraphs) : [],
      photos: photosOf(`m-${row.id}`, row.images),
      voice: row.voice === undefined ? "" : voiceLength(row.voice.seconds),
      fromPage: row.page?.title ?? "",
      author,
      speakerName: row.speaker?.name ?? "",
      speakerPicture: row.speaker?.picture ?? "",
      quoteBody: role === "assistant" ? quotablePlain(row.text) : paragraphs.join("\n\n"),
      initial: initialChar(author === "" ? who : author),
      mine: role === "user" && (author === "" || author === who),
      tools,
      toolsRunning,
      toolsFailed,
      relays: linesOf(`r-${row.id}`, relayStrings),
      toolsLabel: summarizeWorkCapsule(capsuleInputs),
      turnStart: row.turnStart === true,
      turnId,
      turnNumber: turn?.number ?? 0,
      turnEnd: turn !== undefined,
      turnRunning: row.turnRunning === true,
      turnDuration: turn?.durationMs === undefined ? "" : durationLabel(turn.durationMs),
      turnCost:
        turn === undefined || (turn.cost === 0 && turn.tokens === 0)
          ? ""
          : costFormatter.format(turn.cost),
      turnTokens:
        turn === undefined || turn.tokens === 0
          ? ""
          : `${tokensFormatter.format(turn.tokens)} tokens`,
      // Every reply stays readable when the turn folds, and so do a hand-over of the screen, which waits for the
      // person, and a new trigger's key, which they copy; only a row that is nothing but work goes with it.
      workOnly:
        !carriesWords(row) &&
        row.turn === undefined &&
        takeOver === undefined &&
        triggers.length === 0 &&
        connectCards.length === 0 &&
        embeds.length === 0,
      turnLabel: "",
      turnFolds: false,
      turnWorkShown: turnDrawn.has(turnId),
      turnFailed: (turn?.failed ?? false) || turnFailure !== undefined,
      turnFailure: turnFailure === undefined ? "" : failureHeadline(turnFailure.message),
      turnRetry: turnFailure === undefined ? "" : (turnAsked.get(turnId) ?? ""),
      turnFailureRaw:
        turnFailure === undefined ? "" : `${turnFailure.kind} failed: ${turnFailure.message}`,
      at: row.at,
      prevAt,
      url,
      timeIso: row.timeIso,
      diagnostics: row.diagnostics.map((d, dIdx) => ({ key: `${dIdx}`, ...d })),
      gapBefore,
      forkable,
      takeOver: takeOver !== undefined,
      takeOverReason: takeOver ?? "",
      triggers,
      connectCards,
      embeds,
    });
  }
  // A turn's label is its whole work, and a turn's last readable row can come before its tools: the label settles
  // once every row has been read.
  const folded = new Set(
    messages.filter((message) => message.workOnly).map((message) => message.turnId),
  );
  for (const message of messages) {
    // A step names where it ran when any of its turn's work ran on a laptop (ADR 0003).
    const inputs = rowWork.get(message.id) ?? [];
    const work = turnWork.get(message.turnId) ?? inputs;
    message.tools.forEach((tool, index) => {
      const input = inputs[index];
      if (input !== undefined) tool.where = stepPlace(input, work);
    });
  }
  for (const message of messages) {
    if (!message.turnEnd) continue;
    const inputs = turnWork.get(message.turnId);
    message.turnLabel = inputs === undefined ? "" : summarizeWorkCapsule(inputs);
    message.turnFolds =
      folded.has(message.turnId) ||
      message.turnFailureRaw !== "" ||
      message.turnCost !== "" ||
      message.turnTokens !== "";
  }
  // The turn the app is in now: its id tells the running clock which turn it is counting, and its step in flight
  // names what the turn is doing, in the capsule's own words.
  const running = rows.at(-1)?.turnRunning === true;
  return {
    messages,
    gapEnd: gaps[next]?.after ?? 0,
    runningTurn: running ? turnId : 0,
    runningVerb: running ? activePhraseOf(turnWork.get(turnId) ?? []) : "",
  };
};

/** The browser tool whose result hands the workspace's browser screen to the person (src/browser.ts). */
const TAKE_OVER_TOOL = "browser_take_over";
/** The trigger tool whose result's details hand the person a new trigger's key (src/triggers.ts). */
const CREATE_TRIGGER_TOOL = "create_trigger";
/** The tool whose result's details name a page the bot shows inside its message (src/pages.ts). */
const PUBLISH_PAGE_TOOL = "publish_page";

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const tokensFormatter = new Intl.NumberFormat();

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

/**
 * A reply's words as a quote takes them: its Markdown read as the chat draws it, without marks, and without its note
 * references ("[^source]"), which the chat draws as numbers a quote cannot follow.
 */
const quotablePlain = (markdown: string): string =>
  plainText(markdown.replace(/(?<!\])\[\^[^\]\s]+\](?!:)/gu, ""));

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
  const { messages, gapEnd, runningTurn, runningVerb } = messagesOf(
    active,
    runtime.username,
    active?.failure,
  );
  const newestIsFailure = active?.entries.at(-1)?.role === "failure";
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
    entries: messages,
    newest: messages.at(-1)?.id ?? 0,
    earlier: active?.earlier ?? false,
    gaps: active?.gaps.length ?? 0,
    gapEnd,
    queued: queuedOf(active, runtime.username),
    responding: active?.live != null,
    runningTurn,
    runningVerb,
    liveText: active?.live?.text ?? "",
    liveBlocks: active?.live?.text ? replyBlocks(active.live.text, [active.live.text]) : [],
    liveSteps: Math.floor((active?.live?.text.length ?? 0) / 40),
    retrying: active?.live?.retry?.error ?? "",
    compacting: compactionLabel(active?.compactions ?? []),
    // A failure that stopped a turn is told by that turn's footer; the banner is left for one with no turn to own
    // it, so the same failure is never said twice.
    failure: newestIsFailure
      ? ""
      : active?.failure !== undefined && !messages.some((m) => m.turnFailure !== "")
        ? `${active.failure.kind} failed: ${active.failure.message}`
        : "",
    typing: typingLabel(active?.typing ?? []),
    needs: needsOf(parked, state.forms),
    rows,
    archivedRows,
    archivedCount: archivedRows.length,
    forks,
    decisions: decisionsOf(activeId, parked),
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
    // The Worker's paths, on the backend the app talks to: opening one needs the person's sign-in, a shared one none.
    library: state.library.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      bot: item.bot,
      conversationId: item.conversationId,
      at: item.updatedAt,
      open: `${origin}${item.open}`,
      shared: item.shared === undefined ? "" : `${origin}${item.shared}`,
      embed: item.embed === true,
      version: item.version,
      ...frameOf(runtime, item),
    })),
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

/** The approval rules as the sheet shows them, or why a read or a change was refused. */
type RulesView = Result<"readRules">;

const rulesRefused = (error: string): RulesView => ({
  ok: false,
  error,
  confirm: false,
  autoReview: true,
  asks: [],
  allows: [],
});

/** What narrows a rule beyond its tool, in one line: "gh pr comment · #12 · contains “deploy”". */
const ruleDetail = (rule: ApprovalRuleSummary): string =>
  [
    rule.tool,
    rule.operation ?? "",
    rule.target ?? "",
    rule.contains === undefined ? "" : `contains “${rule.contains}”`,
  ]
    .filter((part) => part !== "")
    .join(" · ");

const rulesViewOf = (rules: ApprovalRulesSummary): RulesView => {
  const row = (rule: ApprovalRuleSummary) => ({
    id: rule.id,
    when: rule.when,
    detail: ruleDetail(rule),
  });
  return {
    ok: true,
    error: "",
    confirm: false,
    autoReview: rules.autoReview,
    asks: rules.rules.filter(({ effect }) => effect === "ask").map(row),
    allows: rules.rules.filter(({ effect }) => effect === "allow").map(row),
  };
};

/**
 * Reads the rules, or makes one change to them: the Worker answers with the rules after it, or refuses. A change that
 * lets more run without asking is refused with `confirm` until the person confirms it and it is sent `confirmed`.
 */
const askRules = (
  runtime: Runtime | undefined,
  change: ApprovalRulesChange | undefined,
  confirmed: boolean,
): Promise<RulesView> => {
  if (runtime === undefined) return Promise.resolve(rulesRefused("The session is not connected"));
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const sent = sendFrame(runtime, {
      type: "approval.rules",
      requestId,
      ...(change === undefined ? {} : { change }),
      ...(confirmed ? { confirmed: true as const } : {}),
    });
    if (!sent) {
      resolve(rulesRefused(runtime.state.error ?? "The session is not connected"));
      return;
    }
    runtime.rules.set(requestId, resolve);
  });
};

/** A change as the sheet names it: its action, and the fields that action takes. */
const rulesChange = (
  action: string,
  effect: string,
  when: string,
  tool: string,
  operation: string,
  target: string,
  contains: string,
  id: string,
  on: boolean,
): ApprovalRulesChange | string => {
  switch (action) {
    case "add":
      if (when.trim() === "" || tool.trim() === "")
        return "Say when the rule applies, and its tool.";
      return {
        action: "add",
        effect: effect === "allow" ? "allow" : "ask",
        when: when.trim(),
        tool: tool.trim(),
        ...(operation.trim() === "" ? {} : { operation: operation.trim() }),
        ...(target.trim() === "" ? {} : { target: target.trim() }),
        ...(contains === "" ? {} : { contains }),
      };
    case "remove":
      return { action: "remove", id };
    case "auto_review":
      return { action: "auto_review", on };
    default:
      return `Nothing to change as ${action}.`;
  }
};

/** A chat the Worker made: its conversation id, or why it made none. */
type Made = Result<"createChat">;

/** A chat management command the Worker answered: its refusal in its own words, or nothing at all. */
/** The four sources share this answer: the Worker's own words when it refused one of them, and usually nothing. */
type Managed = Result<"renameChat">;

/**
 * One of the four things a person may do to a chat of their own, sent as the one command the Worker answers: the app
 * shows it as done only when the Worker says so, and shows its own words when it refuses.
 */
const manage = (
  runtime: Runtime | undefined,
  conversationId: number,
  action: ChatManageAction,
): Promise<Managed> => {
  const refused = (error: string): Managed => ({ ok: false, error });
  if (runtime === undefined) return Promise.resolve(refused("The session is not connected"));
  const requestId = crypto.randomUUID();
  return new Promise<Managed>((resolve) => {
    const sent = sendFrame(runtime, {
      type: "conversation.manage",
      requestId,
      conversationId,
      action,
    });
    if (!sent) {
      resolve(refused(runtime.state.error ?? "The session is not connected"));
      return;
    }
    runtime.manages.set(requestId, { settle: resolve });
  });
};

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
  failSearches(runtime);
  // A chat asked for on this socket is not made: the person taps again once the connection is back.
  failChats(runtime);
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
  current.username = username;
  const query = new URLSearchParams({ username });
  if (token !== "") query.set("token", token);
  const from = current.windows.get(ROOT_CONVERSATION_ID)?.resume?.from;
  if (from !== undefined) query.set("fromEntryId", String(from));
  if (scope === "") query.set("resetId", current.workspaceResetId ?? "");
  return fetch(`${socketOrigin}${scopeApi(scope)}/sessions/repo?${query.toString()}`, {
    exactStream(event, socket) {
      if (event.type === "open" && socket !== undefined) {
        current.pages.clear();
        current.framing.clear();
        current.framed.clear();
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
        current.framing.clear();
        current.framed.clear();
        current.probes.clear();
        failSearches(current);
        failChats(current);
        failForks(current, "The session is not connected");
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

const sources: Sources = {
  ...workspacesSources,
  ...configSources,
  ...machineSources,
  ...hooksSources,
  ...computerSources,
  ...appsSources,
  ...devicesSources,
  ...imagesSources,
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
    return new Promise((resolve) => {
      const accepted = (ok: boolean): void =>
        resolve(ack(ok, ok ? "" : (runtime.state.error ?? "")));
      sendRetriable(
        runtime,
        {
          type: "prompt.submit",
          requestId: crypto.randomUUID(),
          conversationId,
          content: prompt,
          ...(images.length === 0 ? {} : { images }),
        },
        accepted,
      );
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
   * Forks one message into a conversation of its own. The direction is required, so a fork with none starts nothing; the server's refusal is
   * the app's own error line.
   */
  forkMessage: ([id, conversationId, entryId, direction]) => {
    const runtime = runtimes.get(id);
    const refuse = (message: string): Result<"forkMessage"> => {
      if (runtime !== undefined) dispatch(runtime, { type: "error", message });
      return { ok: false, conversationId: 0, error: message };
    };
    if (runtime === undefined) return refuse("The session is not connected");
    const wanted = direction.trim();
    if (wanted === "") return refuse("Say what should be different before forking");
    if (wanted.length > MAX_PROMPT_CHARACTERS)
      return refuse(
        `A direction cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`,
      );
    if (entryId < 1) return refuse("That message cannot be forked");
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      runtime.forks.set(requestId, resolve);
      const sent = sendFrame(runtime, {
        type: "fork.submit",
        requestId,
        conversationId,
        entryId,
        direction: wanted,
      });
      if (sent) return;
      runtime.forks.delete(requestId);
      resolve({ ok: false, conversationId: 0, error: runtime.state.error ?? "" });
    });
  },
  // A person cancelled a scheduled instruction from the Activity list: the session ends its delivery and sends the
  // list without it, so nothing is drawn away before the server has it.
  /**
   * What the person is writing, kept on the session so a reload, another device or tomorrow finds it. The answer says
   * only that the frame left: the draft itself comes back in that person's own snapshot.
   */
  saveDraft: ([id, conversationId, text, quoteAuthor, quoteText, shots]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendFrame(runtime, {
      type: "draft.save",
      requestId: crypto.randomUUID(),
      draft: {
        text,
        quoteAuthor,
        quoteText,
        conversationId,
        images: shots.map(({ path, type, name, bytes }) => ({ path, type, name, bytes })),
      },
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  clearDraft: ([id, conversationId]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendFrame(runtime, {
      type: "draft.clear",
      requestId: crypto.randomUUID(),
      conversationId,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  /**
   * A person's answer to a call parked at the approvals gate. `edited` says the card's message was changed, and the
   * changed words go with the answer; the card leaves once the session's graph no longer holds the call.
   */
  decideApproval: ([id, taskId, decision, body, edited]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return Promise.resolve(ack(false, "The session is not connected"));
    if (decision !== "allow" && decision !== "always" && decision !== "deny")
      return Promise.resolve(ack(false, "That is not an answer this card offers"));
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const sent = sendFrame(runtime, {
        type: "approval.decide",
        requestId,
        taskId,
        decision,
        ...(edited && decision !== "deny" ? { body } : {}),
      });
      if (!sent) {
        resolve(ack(false, runtime.state.error ?? "The session is not connected"));
        return;
      }
      runtime.manages.set(requestId, { settle: resolve });
    });
  },
  testSchedule: ([id, scheduleId]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return Promise.resolve(ack(false, "The session is not connected"));
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      if (!sendFrame(runtime, { type: "schedule.test", requestId, scheduleId })) {
        resolve(ack(false, runtime.state.error ?? "The session is not connected"));
        return;
      }
      runtime.manages.set(requestId, { settle: resolve });
    });
  },
  cancelSchedule: ([id, scheduleId]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendFrame(runtime, {
      type: "schedule.cancel",
      requestId: crypto.randomUUID(),
      scheduleId,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  // A person paused or resumed a scheduled instruction from the Activity list: the session marks the row once the
  // pause is committed, so the mark is never drawn before the server has it.
  pauseSchedule: ([id, scheduleId, pause]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendFrame(runtime, {
      type: pause ? "schedule.pause" : "schedule.resume",
      requestId: crypto.randomUUID(),
      scheduleId,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  /**
   * The person sends what an embedded page proposed, with their own press in the app: the session gives it to the bot
   * that made the page, marked as from the page (src/pages.ts, `admitPageMessage`).
   */
  sendPageMessage: ([id, conversationId, item, text]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (text.trim() === "" || text.length > MAX_PAGE_MESSAGE_CHARACTERS)
      return ack(false, "The page's message is empty or too long to send.");
    return new Promise((resolve) => {
      const accepted = (ok: boolean): void =>
        resolve(ack(ok, ok ? "" : (runtime.state.error ?? "")));
      sendRetriable(
        runtime,
        {
          type: "prompt.submit",
          requestId: crypto.randomUUID(),
          conversationId,
          content: text,
          page: item,
        },
        accepted,
      );
    });
  },
  // A person shares a Library item, stops sharing it or removes it: the session sends the Library after the change.
  manageLibrary: ([id, itemId, action]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (action !== "share" && action !== "unshare" && action !== "remove")
      return ack(false, `Unknown Library action: ${action}`);
    const sent = sendFrame(runtime, {
      type: "library.manage",
      requestId: crypto.randomUUID(),
      itemId,
      action,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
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
  /**
   * A chat of the person's own in this repository's session: the Worker creates a conversation nothing else owns, and
   * the chat opens on its first message like the main chat does.
   */
  /**
   * The four verbs on a chat of the person's own. Each is one command with its own action: renaming with no words
   * clears the name, which hands the chat back to the agent, and deleting is permanent and asks the Worker for
   * everything it needs to check first.
   */
  renameChat: ([id, conversationId, title]) =>
    manage(runtimes.get(id), conversationId, { kind: "rename", title }),
  archiveChat: ([id, conversationId, archived]) =>
    manage(runtimes.get(id), conversationId, { kind: "archive", archived }),
  pinChat: ([id, conversationId, pinned]) =>
    manage(runtimes.get(id), conversationId, { kind: "pin", pinned }),
  // A bot's label: its role in a few words; empty words take it away.
  labelChat: ([id, conversationId, label]) =>
    manage(runtimes.get(id), conversationId, { kind: "label", label }),
  // A bot's picture is one of the set the Worker accepts; the menu offers no other.
  pictureChat: ([id, conversationId, picture]) =>
    isBotPicture(picture)
      ? manage(runtimes.get(id), conversationId, { kind: "picture", picture })
      : { ok: false, error: "That picture is not one a bot can wear" },
  // A group chat of the bots the person picked: the Worker refuses any that is not a bot of the workspace.
  createGroupChat: ([id, name, members]) => {
    const runtime = runtimes.get(id);
    const failed = (error: string): Made => ({ ok: false, conversationId: 0, error });
    if (runtime === undefined) return failed("The session is not connected");
    const requestId = crypto.randomUUID();
    return new Promise<Made>((resolve) => {
      const sent = sendFrame(runtime, {
        type: "conversation.create",
        requestId,
        ...(name === "" ? {} : { name }),
        members,
      });
      if (!sent) {
        resolve(failed(runtime.state.error ?? "The session is not connected"));
        return;
      }
      runtime.chats.set(requestId, { settle: resolve });
    });
  },
  deleteChat: ([id, conversationId]) =>
    manage(runtimes.get(id), conversationId, { kind: "delete" }),
  createChat: ([id, name]) => {
    const runtime = runtimes.get(id);
    const failed = (error: string): Made => ({ ok: false, conversationId: 0, error });
    if (runtime === undefined) return failed("The session is not connected");
    const requestId = crypto.randomUUID();
    return new Promise<Made>((resolve) => {
      const sent = sendFrame(runtime, { type: "conversation.create", requestId, name });
      if (!sent) {
        resolve(failed(runtime.state.error ?? "The session is not connected"));
        return;
      }
      runtime.chats.set(requestId, { settle: resolve });
    });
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
  readRules: ([id]) => askRules(runtimes.get(id), undefined, false),
  changeRules: ([
    id,
    action,
    effect,
    when,
    tool,
    operation,
    target,
    contains,
    ruleId,
    on,
    confirmed,
  ]) => {
    const change = rulesChange(action, effect, when, tool, operation, target, contains, ruleId, on);
    return typeof change === "string"
      ? rulesRefused(change)
      : askRules(runtimes.get(id), change, confirmed);
  },
  searchSession: ([id, term]) => {
    const runtime = runtimes.get(id);
    const failed = (error: string): Found => ({ term, error, truncated: false, results: [] });
    if (runtime === undefined) return failed("The session is not connected");
    const asked = term.trim().slice(0, MAX_SEARCH_TERM_CHARACTERS);
    if (asked === "") return failed("");
    failSearches(runtime);
    const requestId = crypto.randomUUID();
    return new Promise<Found>((settle) => {
      const sent = sendFrame(runtime, { type: "session.search", requestId, term: asked });
      if (sent) runtime.searches.set(requestId, { term: asked, settle });
      else settle(failed(runtime.state.error ?? "The session is not connected"));
    });
  },
};

function currentAttemptCounted(runtime: Runtime, attempt: number): void {
  runtime.countedAttempt = attempt;
}

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
