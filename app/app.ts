// The repository session's data: the sessions API (which lists the one session, or none), and its socket read through the React client's own
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox and protocol.
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { CommandOutbox, type RetriableCommand } from "./shared/client/command-outbox.ts";
import { buildActivity, type ActivityUnit } from "./shared/client/activity-tree.ts";
import { conversationFromLink } from "./shared/client/conversation-link.ts";
import {
  initialSessionState,
  sessionReducer,
  type ConversationSnapshot,
  type SessionAction,
  type SessionState,
} from "./shared/client/session-state.ts";
import { splitParagraphs, transcriptRows } from "./shared/client/transcript-rows.ts";
import {
  TranscriptWindow,
  type EntryRequest,
  type TranscriptGap,
} from "./shared/client/transcript-window.ts";
import {
  conversationLabel,
  itemsByConversation,
  proposalOrigin,
  startPrompt,
  holdersOf,
  workItemDetail,
} from "./shared/client/work-items.ts";
import { normalizeUsername } from "./shared/identity.ts";
import {
  IMAGE_REFUSALS,
  IMAGE_TYPES,
  MAX_ENTRY_PAGE,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  MAX_PROMPT_CHARACTERS,
  MAX_SEARCH_TERM_CHARACTERS,
  ROOT_CONVERSATION_ID,
  parseServerEventEnvelope,
  queuedWords,
  type ClientCommand,
  type ConversationSummary,
  type ImageType,
  type PromptImage,
  type ProposalSummary,
  type SearchMatch,
  type WorkItemSummary,
  type WorkStage,
  waitsForPerson,
  workStage,
} from "./shared/protocol.ts";
import type {
  Answer,
  Args,
  Result,
  Sources,
  Storage,
  Store,
  StreamSocket,
} from "./app.contract.d.ts";

// The agent Worker's origin is the build's one setting for people (AGENT_URL); the socket's origin is derived from it
// by scripts/exact-build.mjs, because a grant is read at build time and cannot compute one from the other.
const AGENT: string = import.meta.env.AGENT_URL ?? "";
const SOCKET: string = import.meta.env.AGENT_SOCKET_URL ?? "";
// The build this client is, as scripts/exact-build.mjs named it (the commit); a build made another way says so.
const BUILD: string = import.meta.env.APP_BUILD ?? "unnamed";
// app:/tmp holds what the platform's picker copied and what the app made of it: read to send, written to shrink.
export const grants = `net.fetch ${AGENT}\nnet.websocket ${SOCKET}\nfs.read app:/tmp\nfs.write app:/tmp`;

/** A `conversation.entries` command waiting for its result: the earlier page or the gap it fills. */
type PendingPage = { readonly conversationId: number } & (
  | { readonly kind: "earlier"; readonly request: EntryRequest }
  | { readonly kind: "gap"; readonly gap: TranscriptGap }
);

/**
 * Where the session's socket stands. Connecting until a socket first opens; open while one carries frames (`ending`
 * is the failure that already decided to close it); lost after it dropped, while the next attempt is retried; failed
 * when the server ended it for good, until a socket opens again.
 */
type Connection =
  | { readonly kind: "connecting" }
  | { readonly kind: "open"; readonly socket: StreamSocket; readonly ending?: string }
  | { readonly kind: "lost" }
  | { readonly kind: "failed"; readonly message: string };

/** The socket that can carry a frame now, if any. */
const openSocket = (runtime: Runtime): StreamSocket | undefined =>
  runtime.connection.kind === "open" ? runtime.connection.socket : undefined;

/** Marks the open socket as ending for good with this message; the close that follows makes it failed. */
const endFor = (runtime: Runtime, message: string): void => {
  if (runtime.connection.kind === "open") {
    runtime.connection = { ...runtime.connection, ending: message };
  }
};

// A session's runtime outlives its sockets, as the React hook's state outlives PartySocket's reconnects, and is
// released when the session is left (`leave`).
type Runtime = {
  state: SessionState;
  /** A conversation's view as last received, to apply operations to. */
  views: Map<number, ConversationView>;
  /** What the client holds of each conversation: the entries received or paged in, and the gaps between. */
  windows: Map<number, TranscriptWindow>;
  /** Pages asked for and not yet answered, by request ID. */
  pages: Map<string, PendingPage>;
  /** Searches asked for and not yet answered, by request ID. */
  searches: Map<string, { term: string; settle: (found: Found) => void }>;
  outbox: CommandOutbox;
  connection: Connection;
  /** The attempt whose socket is current; frames of an older one are ignored. */
  generation: number;
  /** Consecutive attempts that did not stay up, for the backoff; a socket that stayed open for 5 s resets it. */
  failures: number;
  /** The attempt whose failure `failures` already counts, since a failed socket reports an error and a close. */
  countedAttempt: number;
  conversationOpened: boolean;
  selectedConversation: number;
  /** The work item key a launch address names (`/w/16`), or "": the conversation to open is that item's. */
  wanted: string;
  /** The name this client joined as: the speaker of its own messages. */
  username: string;
};
const runtimes = new Map<string, Runtime>();

const DEFAULT_FAILURE = "The session connection failed.";
const terminalProtocolClose = (code: number): boolean => code === 1002 || code === 1009;

// PartySocket's reconnect delay grows by 1.3 from 1 s to a 10 s ceiling; this one is without its random start.
const retryDelay = (failures: number): number =>
  Math.round(Math.min(10_000, 1_000 * 1.3 ** failures));

// Entries asked for per page of earlier history or of a gap, as the React client's transcript does (its default).
const PAGE_SIZE = Math.min(50, MAX_ENTRY_PAGE);

const authorized = (token: string): Record<string, string> =>
  token === "" ? {} : { authorization: `Bearer ${token}` };

const titleOf = (title: unknown): string =>
  typeof title === "string" && title !== "" ? title : "Untitled session";

/** A request that was answered by a redirect: a browser gives a `manual` one as an opaque redirect, with status 0. */
const redirected = (response: Response): boolean =>
  response.status === 0 || (response.status >= 300 && response.status < 400);

/**
 * What the sessions list said: the repository's session (ok), no repository served (none), a device token missing or
 * refused (token), a sign-in Cloudflare Access could not confirm (signin), or any other failure (error).
 */
type ListState = "ok" | "none" | "token" | "signin" | "error";

const listSessions = async (token: string): Promise<Result<"listSessions">> => {
  // A failed or redirected list is never an empty one: the person is told, and gets a way on.
  const failure = (state: Exclude<ListState, "ok">): Result<"listSessions"> => ({
    state,
    sessions: [],
  });
  let response: Response;
  try {
    // A redirect is not followed: Cloudflare Access answers one when the cookie expired, and the bearer token is not sent on.
    response = await fetch(`${AGENT}/api/sessions`, {
      headers: authorized(token),
      redirect: "manual",
    });
  } catch {
    return failure("error");
  }
  if (redirected(response)) return failure("signin");
  if (response.status === 401) return failure("token");
  // No repository is served: the Worker lists none (or answers 404), which is not a failure.
  if (response.status === 404) return failure("none");
  if (!response.ok) return failure("error");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failure("error");
  }
  const listed =
    typeof body === "object" && body !== null && "sessions" in body && Array.isArray(body.sessions)
      ? body.sessions
      : [];
  // The agent lists sessions by last use, newest first, and the list keeps that order.
  const sessions = listed.flatMap((value: unknown) =>
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
      ? [
          {
            id: value.id,
            title: titleOf("title" in value ? value.title : undefined),
            // The repository's name, which the header shows; "" when the server sends none, and the title names it.
            repo: "repo" in value && typeof value.repo === "string" ? value.repo : "",
            activeAt:
              "activeAt" in value && typeof value.activeAt === "number" ? value.activeAt : 0,
          },
        ]
      : [],
  );
  return sessions.length === 0 ? failure("none") : { state: "ok", sessions };
};

/** A device token for a client that cannot sign in through Access, as the React client's DeviceToken asks for it. */
const createToken = async (): Promise<Result<"createToken">> => {
  const generic = "Could not create a device token.";
  try {
    const response = await fetch(`${AGENT}/api/tokens`, { method: "POST", redirect: "error" });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      // The server says why in `error`: a token is not enabled, or only a signed-in person may create one.
      const message =
        typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
      return {
        ok: false,
        token: "",
        error: typeof message === "string" && message !== "" ? message : generic,
      };
    }
    const token =
      typeof body === "object" && body !== null && "token" in body ? body.token : undefined;
    return typeof token === "string" && token !== ""
      ? { ok: true, token, error: "" }
      : { ok: false, token: "", error: generic };
  } catch {
    return { ok: false, token: "", error: generic };
  }
};

/** The display name of the person Cloudflare Access signed in, when there is one (the React client's fetchIdentity). */
const loadIdentity = async (token: string, stored: string): Promise<Result<"loadIdentity">> => {
  // A stored name is used as it is: the session opens at once and nothing is asked of the server.
  if (stored !== "") return { name: "" };
  try {
    const response = await fetch(`${AGENT}/api/identity`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (!response.ok) return { name: "" };
    const body: unknown = await response.json();
    return {
      name:
        typeof body === "object" &&
        body !== null &&
        "username" in body &&
        typeof body.username === "string"
          ? normalizeUsername(body.username)
          : "",
    };
  } catch {
    return { name: "" };
  }
};

// ---- A session's state, through the reducer.

const dispatch = (runtime: Runtime, action: SessionAction): void => {
  runtime.state = sessionReducer(runtime.state, action);
};

const newRuntime = (conversation: number, username: string, wanted: string): Runtime => ({
  state: initialSessionState,
  views: new Map(),
  windows: new Map(),
  pages: new Map(),
  searches: new Map(),
  outbox: new CommandOutbox(),
  connection: { kind: "connecting" },
  generation: 0,
  failures: 0,
  countedAttempt: -1,
  conversationOpened: false,
  selectedConversation: conversation,
  wanted,
  username,
});

const windowOf = (runtime: Runtime, conversationId: number): TranscriptWindow => {
  let window = runtime.windows.get(conversationId);
  if (window === undefined) {
    window = new TranscriptWindow();
    runtime.windows.set(conversationId, window);
  }
  return window;
};

/** The reducer's input for a conversation: the client's whole transcript, which keeps what left the view's window. */
const showView = (runtime: Runtime, conversationId: number, view: ConversationView): void => {
  runtime.views.set(conversationId, view);
  dispatch(runtime, {
    type: "view",
    conversationId,
    view: windowOf(runtime, conversationId).merge(view),
  });
};

type ClientReport = Extract<ClientCommand, { type: "client.report" }>;

/** The most a client tells in one visit: a failure that loops must not flood the log. */
const MAX_REPORTS = 10;

// The reports belong to the visit, not to a session's runtime: an error while the app starts happens before any
// runtime exists, and is told once a socket opens.
const reports: ClientReport[] = [];
const reported = new Set<string>();

/** Sends what is held, when a socket is open to carry it. */
const flushReports = (runtime: Runtime): void => {
  const socket = openSocket(runtime);
  if (socket === undefined) return;
  for (const each of reports.splice(0)) socket.send(JSON.stringify(each));
};

/**
 * Tells the Worker of a failure of this client, once per distinct failure: the Worker cannot see a browser's error
 * or a screen that stayed blank, and its log is where such a thing is looked for.
 */
const report = (
  kind: ClientReport["kind"],
  message: string,
  detail: string,
  route: string,
): void => {
  // An error may carry no words; the report still says that something failed.
  const said = message.trim() === "" ? "error with no message" : message;
  const key = `${kind}|${said}`;
  if (reported.has(key) || reported.size >= MAX_REPORTS) return;
  reported.add(key);
  // Held here, and sent on the socket's next turn (`flushReports`): a socket sends only inside one of the app's own
  // turns, and an error event is the browser's turn.
  reports.push({ type: "client.report", kind, message: said, detail, build: BUILD, route });
};

const here = (): string => {
  const location = (globalThis as { location?: { pathname?: string } }).location;
  return location?.pathname ?? "";
};

// An error nothing caught, and a promise nothing handled: a browser tells its window, and the app tells the Worker.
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

/** Asks for a page of a conversation's entries unless the same one is already asked for. */
const requestPage = (
  runtime: Runtime,
  pending: PendingPage,
  range: { minEntryId?: number; maxEntryId?: number; order: "ascending" | "descending" },
): boolean => {
  const asked = [...runtime.pages.values()].some(
    (each) =>
      each.conversationId === pending.conversationId &&
      each.kind === pending.kind &&
      (each.kind !== "gap" || (pending.kind === "gap" && each.gap.after === pending.gap.after)),
  );
  if (asked) return true;
  const requestId = crypto.randomUUID();
  const sent = sendFrame(runtime, {
    type: "conversation.entries",
    requestId,
    conversationId: pending.conversationId,
    ...(range.minEntryId === undefined ? {} : { minEntryId: range.minEntryId }),
    ...(range.maxEntryId === undefined ? {} : { maxEntryId: range.maxEntryId }),
    order: range.order,
    limit: PAGE_SIZE,
  });
  if (sent) runtime.pages.set(requestId, pending);
  return sent;
};

/** One frame of the session socket, as usePiSession's message listener handles it. */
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
        ? foundOf(runtime, asked.term, parsed.matches ?? [], parsed.truncated === true)
        : { term: asked.term, error: parsed.error.message, truncated: false, results: [] },
    );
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
    const page = parsed.page ?? { items: [] };
    const view =
      pending.kind === "earlier"
        ? window?.addEarlier(page, pending.request)
        : window?.addGap(pending.gap, page);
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
  dispatch(runtime, { type: "event", event: parsed });
  if (parsed.type === "session.snapshot" && !runtime.conversationOpened) {
    runtime.conversationOpened = true;
    // A work item's address names the item, whose conversation the session keeps: that one opens first, so the app lands on
    // the item rather than on the main chat. A key the session has no item for opens the conversation the address's
    // fallback names, and the location is corrected once the app sees no such item.
    const wanted =
      runtime.wanted === ""
        ? undefined
        : (parsed.session.workItems ?? []).find((item) => item.id === runtime.wanted)
            ?.conversationId;
    const desired = wanted ?? runtime.selectedConversation;
    const conversations = parsed.session.conversations;
    const conversationId = conversations.some(({ id }) => id === desired)
      ? desired
      : (conversations.find(({ id }) => id === ROOT_CONVERSATION_ID)?.id ?? conversations[0]?.id);
    if (conversationId !== undefined) {
      runtime.selectedConversation = conversationId;
      if (conversationId !== ROOT_CONVERSATION_ID) {
        dispatch(runtime, { type: "select", conversationId });
        socket.send(
          JSON.stringify({
            type: "conversation.open",
            requestId: crypto.randomUUID(),
            conversationId,
          } satisfies ClientCommand),
        );
      }
    }
    // Restore the previous watch first, then deliver the prompts the server has not acknowledged.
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

const connectionOf = ({ connection }: Runtime): string => {
  switch (connection.kind) {
    case "open":
      return connection.ending === undefined ? "live" : "failed";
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
  retryMs: 0,
  error: "",
  active: 0,
  activeTitle: "",
  activeLabel: "Conversation",
  loaded: false,
  model: "",
  thinking: "",
  tokens: "",
  cost: "",
  entries: [],
  newest: 0,
  earlier: false,
  gaps: 0,
  gapEnd: 0,
  queued: [],
  responding: false,
  liveText: "",
  liveSteps: 0,
  retrying: "",
  compacting: "",
  failure: "",
  typing: "",
  needs: [],
  rows: [],
  doneRows: [],
  doneCount: 0,
  decisions: [],
  itemIssue: "",
  itemIssueUrl: "",
  itemPr: false,
  itemPrUrl: "",
  itemGrant: "",
  itemKey: "",
  itemHref: "",
  itemLink: "",
  itemConversation: 0,
  itemHold: "",
  itemCorrected: "",
  activityLoaded: false,
  work: [],
  scheduled: [],
});

/** Tools that hand a message to a worker: shown as one quiet line, not as machine work. */
const RELAY_TOOLS: ReadonlySet<string> = new Set(["work_item_message", "subagent_message"]);

const recordOf = (json: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const firstLine = (text: string, limit = 90): string => (text.split("\n")[0] ?? "").slice(0, limit);

/**
 * A worker's own words, quoted and cut to one row's worth: the question a person has to answer, or what a worker
 * proposes to do, as it wrote it. A row leads with it so nothing has to be opened to know what is asked.
 */
const quoted = (words: string, limit = 120): string => {
  const line = words.replace(/\s+/g, " ").trim();
  const short = line.length > limit ? `${line.slice(0, limit).trimEnd()}…` : line;
  return `"${short}"`;
};

/** A work item's name as a row's second line: what it is called, then its issue number. */
const named = (item: WorkItemSummary): string =>
  item.issue === undefined ? item.title : `${item.title} · Issue #${item.issue}`;

/** What a person has to answer on an item: the worker's question in its own words, or, with none, that it asked. */
const asked = (item: WorkItemSummary): string => {
  const words = item.question ?? item.wait ?? item.summary;
  return words === undefined || words.trim() === "" ? `Answer "${item.title}"` : quoted(words);
};

/** What a person may start: the agent's own words for the work, or, with none, a sentence naming the proposal. */
const planned = (proposal: ProposalSummary): string =>
  proposal.plan.trim() === "" ? `Start "${proposal.title}"?` : quoted(proposal.plan);

/** What a tool call was asked, as one short line: its command, path or first text argument. */
const summaryOf = (args: Record<string, unknown>): string => {
  for (const key of ["command", "cmd", "path", "file", "url", "query", "id"]) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return firstLine(value);
  }
  const first = Object.values(args).find((value) => typeof value === "string");
  return typeof first === "string" ? firstLine(first) : "";
};

// ---- The images a person attaches to a message.

/** The longest side an attached image keeps: a screenshot stays readable, and a phone's photo fits in a frame. */
const MAX_IMAGE_DIMENSION = 1280;

const imageType = (type: string): ImageType | undefined =>
  IMAGE_TYPES.find((each) => each === type);

/** A file's bytes in base64, which is how a prompt carries an image. */
const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
};

const refusedShot = (error: string): Result<"prepareShot"> => ({
  ok: false,
  error,
  path: "",
  type: "",
  name: "",
  bytes: 0,
});

/**
 * What the app makes of a picked file before the composer shows it: a picture a provider takes as it is, one shrunk to
 * what a message may carry, or the words of a refusal. The file itself is left untouched, so a reload keeps the preview.
 */
const preparePicked = async (
  [path, type, name, count]: Args<"prepareShot">,
  _store: Store,
  storage: Storage,
): Promise<Result<"prepareShot">> => {
  if (count >= MAX_IMAGES_PER_MESSAGE) return refusedShot(IMAGE_REFUSALS.count);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await storage.fs.readFile(path));
  } catch {
    return refusedShot("That file could not be read.");
  }
  const kind = imageType(type);
  if (kind !== undefined && bytes.length <= MAX_IMAGE_BYTES) {
    return { ok: true, error: "", path, type: kind, name, bytes: bytes.length };
  }
  // Everything else is decoded and encoded once more: a phone's photo is several megabytes, and a HEIC is no type a
  // provider takes. The host applies the orientation and writes no location metadata.
  const png = type === "image/png";
  const to = `app:/tmp/upload/${crypto.randomUUID()}${png ? ".png" : ".jpg"}`;
  try {
    await storage.fs.mkdir("app:/tmp/upload").catch(() => undefined);
    const out = await storage.fs.compressImage(path, to, {
      maxDimension: MAX_IMAGE_DIMENSION,
      maxBytes: MAX_IMAGE_BYTES,
      ...(png ? { type: "image/png" as const } : {}),
    });
    return { ok: true, error: "", path: out.path, type: out.type, name, bytes: out.size };
  } catch {
    // A picture this host cannot decode, or one too large to shrink any further: refused in the person's words.
    return refusedShot(kind === undefined ? IMAGE_REFUSALS.type : IMAGE_REFUSALS.size);
  }
};

/**
 * The images of a message as the transcript draws them: each as a data: URL's type and bytes, in the order the entry
 * stored them.
 */
const photosOf = (images: readonly { readonly type: string; readonly data: string }[]) =>
  images.map(({ type, data }) => ({ type, data }));

/** The speaker the agent's host put in front of a person's prompt: "[kim]\ncontent". */
const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;

/**
 * A report the agent's host wrote into the conversation for the agent to read: "[work item #5 "Title"] ready for
 * review: …", "[subagent 3 · label] …". No person said it, so it is drawn as a quiet line and never as a bubble.
 */
const HOST_REPORT = /^\[((?:work item|subagent|superagent) [^\]\n]{0,200})\]\s*/;

/** The note the host adds for the model at the start of a turn; it tells a person nothing. */
const TIME_NOTE = /^Current time: \S+\.?$/;

/**
 * A host report as an event: what it is about, how it ended (`ready`, `failed` or "" for anything else) and what it
 * says. A work item is named by its title; a pull request ready for review becomes a link that says so.
 */
const eventOf = (
  source: string,
  said: string,
): { label: string; tone: "ready" | "failed" | ""; text: string; url: string } => {
  const item = /^work item (\S+) "(.*)"$/.exec(source);
  const label = item === null ? source : `${item[2]} · ${item[1]}`;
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

/** A search that can no longer be answered, because the socket that carried it is gone. */
const failSearches = (runtime: Runtime): void => {
  for (const { term, settle } of runtime.searches.values()) {
    settle({ term, error: "The session is not connected", truncated: false, results: [] });
  }
  runtime.searches.clear();
};

/** Markdown's own characters in a message's words, written as themselves. */
const plainMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]()#+!|<>~&-]/g, "\\$&");

/** A snippet as markdown with the first occurrence of the term in bold. */
const boldTerm = (snippet: string, term: string): string => {
  const needle = term.trim().toLowerCase();
  const index = needle === "" ? -1 : snippet.toLowerCase().indexOf(needle);
  if (index === -1) return plainMarkdown(snippet);
  const end = index + needle.length;
  return `${plainMarkdown(snippet.slice(0, index))}**${plainMarkdown(snippet.slice(index, end))}**${plainMarkdown(snippet.slice(end))}`;
};

/** The matches as the Search screen lists them: each under the name its conversation has in the list. */
const foundOf = (
  runtime: Runtime,
  term: string,
  matches: readonly SearchMatch[],
  truncated: boolean,
): Found => {
  const state = runtime.state;
  const { rows, doneRows } = homeOf(state, itemsByConversation(state.workItems), true);
  const named = new Map([...rows, ...doneRows].map((row) => [row.id, row]));
  return {
    term,
    error: "",
    truncated,
    results: matches.map((match) => {
      const row = named.get(match.conversationId);
      const snippet = boldTerm(match.snippet.replace(/\s+/g, " ").trim(), term);
      return {
        key: `${match.conversationId}-${match.entryId}`,
        conversationId: match.conversationId,
        title: row?.title ?? `Conversation ${match.conversationId}`,
        kind: row?.kind ?? "chat",
        who: match.role === "assistant" ? "Agent" : (match.author ?? "Agent's work"),
        snippet,
        at: match.at,
      };
    }),
  };
};

/**
 * What waits to reach the worker, in the slot it commits to: the conversation's own inputs, then the requests the work
 * item has not picked up yet, oldest first. A request is keyed `w1`, `w2`… since it has no submission of its own, and
 * carries the name of whoever asked, which the view leaves out for the person reading it.
 */
const queuedOf = (
  active: ConversationSnapshot | undefined,
  item: WorkItemSummary | undefined,
  who: string,
): Result<"follow">["queued"] => [
  ...(active?.queued ?? []).map(({ submissionId, text, images }) => {
    const speaker = SPEAKER.exec(text);
    const author = speaker?.[1] ?? who;
    return {
      key: String(submissionId),
      author,
      mine: author === who,
      paragraphs: splitParagraphs(speaker === null ? text : text.slice(speaker[0].length)),
      photos: photosOf(images),
    };
  }),
  ...(item?.waiting ?? []).map(({ author, text, images }, index) => ({
    key: `w${index + 1}`,
    author,
    mine: author !== "" && author === who,
    paragraphs: splitParagraphs(text),
    photos: photosOf(images ?? []),
  })),
];

/**
 * The messages the workspace draws, each with the gap right before it (the gap's `after`, else 0). Times go out as
 * instants (`at`): the view tells them on the platform, in the viewer's zone, each at its own offset.
 */
const messagesOf = (
  active: ConversationSnapshot | undefined,
  who: string,
  workItems: readonly WorkItemSummary[],
): { messages: Result<"follow">["entries"]; gapEnd: number } => {
  const gaps = active?.gaps ?? [];
  const rows = transcriptRows(active?.entries ?? [], active?.tools ?? [], active?.live != null, {
    now: 0,
    formatTimes: false,
    gaps,
  });
  const messages: Result<"follow">["entries"] = [];
  let next = 0;
  let before = 0;
  for (const row of rows) {
    // A hidden row leaves a gap before it to the next row that shows, so "Load missing messages" is still offered.
    if (
      row.role === "system" &&
      row.paragraphs.every((paragraph) => TIME_NOTE.test(paragraph.trim()))
    ) {
      continue;
    }
    const gap = gaps[next];
    const gapBefore = gap !== undefined && gap.after < row.id ? gap.after : 0;
    if (gapBefore !== 0) next += 1;
    let paragraphs = [...row.paragraphs];
    let author = "";
    let role: string = row.role;
    let label = row.label;
    let detail = row.detail;
    let url = "";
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
    const relays: string[] = [];
    const tools: Result<"follow">["entries"][number]["tools"] = [];
    for (const execution of row.executions) {
      const { time: _time, ...rest } = execution;
      const args = recordOf(execution.args);
      // A relay that failed is a failed tool: it names the tool and shows its error, not a delivery.
      if (RELAY_TOOLS.has(execution.name) && execution.status !== "failed") {
        const id = typeof args.id === "string" ? args.id : "";
        const item = workItems.find((candidate) => candidate.id === id);
        const target = execution.name === "work_item_message" ? "worker" : "subagent";
        relays.push(item === undefined ? target : `${target} · ${item.title}`);
        continue;
      }
      const reason = firstLine(execution.paragraphs[0] ?? execution.diagnostics[0]?.message ?? "");
      tools.push({
        ...rest,
        paragraphs: [...execution.paragraphs],
        diagnostics: [...execution.diagnostics],
        summary: summaryOf(args),
        reason: execution.status === "failed" ? reason : "",
      });
    }
    const running = tools.some(({ status }) => status === "running" || status === "waiting");
    const noun = tools.length === 1 ? "tool" : "tools";
    // The time of the message shown before this one: a divider is drawn when it was long ago or on another day.
    const prevAt = before;
    if (row.at !== 0) before = row.at;
    messages.push({
      id: row.id,
      role,
      label,
      detail,
      text: row.text,
      paragraphs,
      photos: photosOf(row.images),
      author,
      mine: role === "user" && (author === "" || author === who),
      tools,
      relays,
      toolsLabel: tools.length === 0 ? "" : `${running ? "Using" : "Used"} ${tools.length} ${noun}`,
      at: row.at,
      prevAt,
      url,
      timeIso: row.timeIso,
      diagnostics: [...row.diagnostics],
      gapBefore,
    });
  }
  // A gap past the last shown message, as after a reconnect whose window was empty.
  return { messages, gapEnd: gaps[next]?.after ?? 0 };
};

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

/** A piece of work's title and glyph, as the conversations list names it: its work item, the main chat, else its role. */
const workOf = (
  unit: ActivityUnit,
  items: Map<number, WorkItemSummary>,
  conversations: readonly ConversationSummary[],
): Result<"follow">["work"][number] => {
  const item = items.get(unit.conversationId);
  const summary = conversations.find(({ id }) => id === unit.conversationId);
  const title =
    item !== undefined
      ? item.title
      : unit.conversationId === ROOT_CONVERSATION_ID
        ? "Main chat"
        : unit.role === "triage"
          ? "Triage"
          : unit.role === "subagent"
            ? unit.label === ""
              ? "Subagent"
              : `Subagent: ${unit.label}`
            : summary === undefined
              ? `Conversation ${unit.conversationId}`
              : conversationLabel(summary, undefined, true);
  return {
    id: unit.conversationId,
    kind: item === undefined ? "chat" : kindOf(item),
    title,
    doing: unit.doing,
    section: unit.section,
    wakeAt: unit.wakeAt,
  };
};

/** The runtime information of a conversation, as the React client's ConversationDetails words it. */
const detailsOf = (
  active: ConversationSnapshot | undefined,
): Pick<Result<"follow">, "model" | "thinking" | "tokens" | "cost"> => {
  if (active === undefined) return { model: "", thinking: "", tokens: "", cost: "" };
  const agent = active.agent;
  let tokens = 0;
  let cost = 0;
  for (const bucket of [active.usage?.models ?? {}, active.usage?.tools ?? {}]) {
    for (const value of Object.values(bucket)) {
      tokens += value.totalTokens;
      cost += value.cost.total;
    }
  }
  return {
    model:
      agent?.model === undefined
        ? "Provider default"
        : `${agent.model.provider}/${agent.model.modelId}`,
    thinking: agent?.thinkingLevel ?? "off",
    tokens: tokens.toLocaleString(),
    cost: costFormatter.format(cost),
  };
};

type Row = Result<"follow">["rows"][number];

const pullNumber = (url: string | undefined): string => /\/pull\/(\d+)/.exec(url ?? "")?.[1] ?? "";

/** The pull request of a work item, as a sentence's noun: "pull request #35". */
const pullRequestOf = (item: WorkItemSummary): string => {
  const number = pullNumber(item.prUrl);
  return number === "" ? "the pull request" : `pull request #${number}`;
};

/** Whether a work item waits for a person: it asked something, or its pull request is ready for review. */
const waits = (item: WorkItemSummary): boolean => waitsForPerson(workStage(item));

/** The icon that says what a work item is: a running branch, its pull request, or the issue. */
const kindOf = (item: WorkItemSummary): string =>
  workStage(item) === "running" ? "branch" : item.prUrl !== undefined ? "pr" : "issue";

/**
 * A work item's state as one short phrase: what is true of it now, and how many requests its worker has not picked up
 * yet. Nothing waiting takes no space.
 */
const phraseOf = (item: WorkItemSummary): string => {
  const waiting = item.waiting?.length ?? 0;
  // The count must stay readable in the narrow column beside a conversation, so it takes the issue number's place.
  return waiting === 0 ? stateWords(item) : `${stateWords(item, true)} · ${queuedWords(waiting)}`;
};

/**
 * What a work item does now, in one phrase: its stage, or the pull request that waits for a review. A brief one leaves
 * the issue number out.
 */
const stateWords = (item: WorkItemSummary, brief = false): string => {
  const issue = item.issue === undefined || brief ? "" : `Issue #${item.issue}`;
  const plain = (word: string): string => (issue === "" ? word : `${word} · ${issue}`);
  const stage = workStage(item);
  // A person asked to wait: that, not the stage, is what is true of the work now.
  const held = holdersOf(item);
  if (held !== "" && stage !== "closed") return plain(held);
  switch (stage) {
    case "closed":
      return issue === "" ? "Closed" : `${issue} · closed`;
    // What waits for a person is said once, by its card under Needs you; the row names the state plainly.
    case "review": {
      const pull = pullRequestOf(item);
      return `${pull[0]!.toUpperCase()}${pull.slice(1)}`;
    }
    case "answer":
      return issue === "" ? "Asked a question" : issue;
    // The red mark says it failed; the phrase says why, until a person's message starts it again.
    case "failed":
      return item.error === undefined ? "Paused until you write again" : firstLine(item.error, 70);
    case "queued":
      return plain("Queued");
    case "running":
      return plain("Running");
    case "finished":
      return plain("Finished");
  }
};

/** Where each stage stands in the list: waiting for a person, failed, queued or running, then folded under Done. */
const RANK: Readonly<Record<WorkStage, number>> = {
  answer: 0,
  review: 0,
  failed: 1,
  queued: 2,
  running: 2,
  finished: 3,
  closed: 3,
};
const DONE_RANK = 3;

/** The mark at a row's end: a spinner while it runs, the word Failed, or nothing. */
const markOf = (item: WorkItemSummary): string => {
  const stage = workStage(item);
  return stage === "failed" ? "failed" : stage === "running" ? "running" : "";
};

/** The last thing the agent said in a conversation, shortened to a line, when its transcript is held. */
const lastSaid = (snapshot: ConversationSnapshot | undefined): string => {
  const entry = snapshot?.entries.findLast((each) => each.role === "assistant" && each.text !== "");
  return entry === undefined ? "" : firstLine(entry.text.replace(/\s+/g, " "), 90);
};

/** The conversations of the home: the main chat, then work items by who needs whom. */
const homeOf = (
  state: SessionState,
  items: Map<number, WorkItemSummary>,
  withWaiting = false,
): { rows: Row[]; doneRows: Row[] } => {
  const rows: Row[] = [];
  const done: Row[] = [];
  const main = state.conversations.find(({ id }) => id === ROOT_CONVERSATION_ID);
  if (main !== undefined) {
    rows.push({
      id: main.id,
      kind: "chat",
      title: "Main chat",
      phrase: lastSaid(state.snapshots[main.id]) || "Talk with the agent about the repository",
      mark: "",
    });
  }
  const work = [...items.values()]
    .map((item, index) => ({ item, index }))
    .sort((a, b) => RANK[workStage(a.item)] - RANK[workStage(b.item)] || a.index - b.index);
  for (const { item } of work) {
    const row: Row = {
      id: item.conversationId,
      kind: kindOf(item),
      title: item.title,
      phrase: phraseOf(item),
      mark: markOf(item),
    };
    // A work item that waits for a person has its card under Needs you; it is said once, so the list leaves it out.
    if (waits(item) && !withWaiting) continue;
    (RANK[workStage(item)] === DONE_RANK ? done : rows).push(row);
  }
  return { rows, doneRows: done };
};

/**
 * What waits for a person, one sentence each: the worker's own words when it asked or proposed something, so the
 * question leads, and a sentence starting with a verb when it is a pull request to review.
 */
const needsOf = (
  items: readonly WorkItemSummary[],
  proposals: readonly ProposalSummary[],
): Result<"follow">["needs"] => [
  ...proposals.map((proposal) => ({
    key: `p-${proposal.id}`,
    sentence: planned(proposal),
    sub: `${proposal.title} · proposed from ${proposalOrigin(proposal)}`,
    conversationId: ROOT_CONVERSATION_ID,
  })),
  ...items.filter(waits).map((item) => ({
    key: `i-${item.conversationId}`,
    sentence: workStage(item) === "review" ? `Review ${pullRequestOf(item)}` : asked(item),
    sub: workStage(item) === "review" ? item.title : named(item),
    conversationId: item.conversationId,
  })),
];

/** The decisions of the open conversation, pinned above its composer: the first one not put off shows. */
const decisionsOf = (
  activeId: number,
  items: readonly WorkItemSummary[],
  proposals: readonly ProposalSummary[],
): Result<"follow">["decisions"] => {
  if (activeId === ROOT_CONVERSATION_ID) {
    return proposals.map((proposal) => {
      const origin = proposalOrigin(proposal);
      return {
        key: `p-${proposal.id}`,
        identity: `p-${proposal.id}`,
        kind: "start",
        title: planned(proposal),
        sub: `${proposal.title} · proposed from ${origin}. Nothing runs until you start it.`,
        label: "Start",
        prompt: startPrompt(proposal),
        url: "",
      };
    });
  }
  return items
    .filter((item) => item.conversationId === activeId && waits(item))
    .map((item) =>
      workStage(item) === "review"
        ? {
            key: `i-${item.conversationId}`,
            identity: `i-${item.conversationId}:${item.questionKey ?? JSON.stringify(item.question ?? item.wait ?? item.summary ?? item.error ?? "")}`,
            kind: "review",
            title: `Review ${pullRequestOf(item)}`,
            sub: "The worker is finished and waits for your review.",
            label: "Open pull request",
            prompt: "",
            url: workItemDetail(item).prUrl,
          }
        : {
            key: `i-${item.conversationId}`,
            identity: `i-${item.conversationId}:${item.questionKey ?? JSON.stringify(item.question ?? item.wait ?? item.summary ?? item.error ?? "")}`,
            kind: "answer",
            title: asked(item),
            sub: named(item),
            label: "Send",
            prompt: "",
            url: "",
          },
    );
};

/** A schedule's cadence in words. */
const cadenceOf = (every: string | undefined): string =>
  every === undefined ? "Once" : `Every ${every}`;

const snapshotOf = (runtime: Runtime | undefined): Result<"follow"> => {
  if (runtime === undefined) return emptyLive("connecting");
  const state = runtime.state;
  const wanted = runtime.wanted;
  const activeId = state.activeConversationId ?? 0;
  const active = state.activeConversationId === undefined ? undefined : state.snapshots[activeId];
  const { messages, gapEnd } = messagesOf(active, runtime.username, state.workItems);
  const items = itemsByConversation(state.workItems);
  const activeItem = items.get(activeId);
  const detail = activeItem === undefined ? undefined : workItemDetail(activeItem);
  const activity = buildActivity(state.activity);
  const activeSummary = state.conversations.find(({ id }) => id === state.activeConversationId);
  const { rows, doneRows } = homeOf(state, items);
  return {
    activeLabel:
      activeSummary === undefined
        ? "Conversation"
        : conversationLabel(activeSummary, activeItem, items.size > 0),
    activeTitle:
      activeItem !== undefined
        ? activeItem.title
        : activeId === ROOT_CONVERSATION_ID
          ? "Main chat"
          : activeSummary === undefined
            ? "Conversation"
            : conversationLabel(activeSummary, undefined, true),
    ...detailsOf(active),
    status: connectionOf(runtime),
    retryMs: retryDelay(runtime.failures),
    error: state.error ?? "",
    active: activeId,
    loaded: active !== undefined,
    entries: messages,
    newest: messages.at(-1)?.id ?? 0,
    earlier: active?.earlier ?? false,
    gaps: active?.gaps.length ?? 0,
    gapEnd,
    queued: queuedOf(active, activeItem, runtime.username),
    responding: active?.live != null,
    liveText: active?.live?.text ?? "",
    liveSteps: Math.floor((active?.live?.text.length ?? 0) / 40),
    retrying: active?.live?.retry?.error ?? "",
    compacting: compactionLabel(active?.compactions ?? []),
    failure:
      active?.failure === undefined
        ? ""
        : `${active.failure.kind} failed: ${active.failure.message}`,
    typing: typingLabel(active?.typing ?? []),
    needs: needsOf(state.workItems, state.proposals),
    rows,
    doneRows,
    doneCount: doneRows.length,
    decisions: decisionsOf(activeId, state.workItems, state.proposals),
    itemIssue: detail?.issue ?? "",
    itemIssueUrl: detail?.issueUrl ?? "",
    itemPr: detail?.hasPr ?? false,
    itemPrUrl: detail?.prUrl ?? "",
    itemGrant: detail?.grant ?? "",
    itemKey: detail?.key ?? "",
    itemHref: detail?.href ?? "",
    // The link a person shares carries the app's own origin, which a native app has no address bar to give it.
    itemLink: detail === undefined || AGENT === "" ? "" : `${AGENT}${detail.href}`,
    // The conversation the work item a launch address names has; 0 (no such item) is the link the app answers as one it
    // cannot open, as it answers a conversation it does not have.
    itemConversation:
      wanted === "" ? 0 : (state.workItems.find((item) => item.id === wanted)?.conversationId ?? 0),
    itemHold: detail?.hold ?? "",
    itemCorrected: detail?.corrected ?? "",
    activityLoaded: activity.loaded,
    work: activity.units.map((unit) => workOf(unit, items, state.conversations)),
    scheduled: state.scheduled.map((each) => ({
      id: each.id,
      title: each.title,
      nextAt: each.nextAt,
      cadence: cadenceOf(each.every),
    })),
  };
};

/** The error of a location that names no conversation the server could be asked for. */
const BAD_LINK = "not a conversation";

const ack = (ok: boolean, error = ""): Result<"submitPrompt"> => ({ ok, error });

const follow = (
  id: string,
  token: string,
  username: string,
  attempt: number,
  deepLink: string,
  wanted: string,
): Promise<Result<"follow">> => {
  // The conversation a link names is opened with the session's first snapshot, when the React client accepts it.
  const linked = conversationFromLink(deepLink === "" ? null : deepLink);
  let runtime = runtimes.get(id);
  if (runtime === undefined) {
    runtime = newRuntime(linked ?? ROOT_CONVERSATION_ID, username, wanted);
    runtimes.set(id, runtime);
  }
  const current = runtime;
  current.wanted = wanted;
  current.username = username;
  const query = new URLSearchParams({ username });
  // The browser's socket cannot set headers, so the device token rides in the query.
  if (token !== "") query.set("token", token);
  // A WebSocket is a fetch of a ws: URL with exactStream, opened synchronously.
  return fetch(`${SOCKET}/api/sessions/${encodeURIComponent(id)}?${query.toString()}`, {
    exactStream(event, socket) {
      // An open that hands over no socket carries nothing; the attempt's close or its abandonment follows.
      if (event.type === "open" && socket !== undefined) {
        // A newer attempt supersedes an older one.
        current.generation = attempt;
        // A socket that opens is a working connection again: what ended the last one is over.
        current.connection = { kind: "open", socket };
        flushReports(current);
        current.conversationOpened = false;
        dispatch(current, { type: "clear-error" });
        return snapshotOf(current);
      }
      if (attempt < current.generation) return snapshotOf(current);
      if (event.type === "message" && socket !== undefined) {
        flushReports(current);
        receive(current, socket, event.data);
        return snapshotOf(current);
      }
      if (event.type === "close" || event.type === "error") {
        const was = current.connection;
        current.pages.clear();
        failSearches(current);
        // Ended for good: by a failure this client found, by the server's protocol close, or still failed.
        const reason = event.type === "close" ? (event.reason ?? "") : "";
        const ended =
          was.kind === "open" && was.ending !== undefined
            ? was.ending
            : event.type === "close" && terminalProtocolClose(event.code ?? 0)
              ? reason || DEFAULT_FAILURE
              : was.kind === "failed"
                ? was.message
                : undefined;
        if (ended !== undefined) {
          current.connection = { kind: "failed", message: ended };
          current.outbox.clear();
          dispatch(current, { type: "error", message: ended });
        } else {
          // Every failed attempt counts once, whether it opened or not, so the delay grows to its ceiling.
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
  listSessions: ([token]) => listSessions(token),
  loadIdentity: ([token, stored]) => loadIdentity(token, stored),
  retryList: () => ack(true),
  // A socket that stayed open for 5 s starts the backoff over (partysocket's minUptime); one that dropped sooner does not.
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
  // An attempt that neither opened nor failed in 4 s counts as a failure; the client then drops its stream.
  abandon: ([id, attempt]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return { retryMs: retryDelay(0) };
    if (runtime.countedAttempt !== attempt) {
      runtime.failures += 1;
      runtime.countedAttempt = attempt;
    }
    return { retryMs: retryDelay(runtime.failures) };
  },
  normalizeName: ([name]) => ({ name: normalizeUsername(name) }),
  follow: ([id, token, username, attempt, deepLink, wanted]) =>
    follow(id, token, username, attempt, deepLink, wanted),
  prepareShot: preparePicked,
  // Answers once the server acknowledges the prompt (command.result), as usePiSession's submitPrompt does.
  submitPrompt: async ([id, conversationId, content, shots], _store, storage) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    // What the caller reads back is the words of a refusal, which the composer shows where it stands.
    const refuse = (message: string): Result<"submitPrompt"> => {
      dispatch(runtime, { type: "error", message });
      return ack(false, message);
    };
    if (content.trim().length === 0 && shots.length === 0)
      return refuse("A message must contain text or an image");
    if (content.length > MAX_PROMPT_CHARACTERS)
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
          content,
          ...(images.length === 0 ? {} : { images }),
        },
        accepted,
      );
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
    const sent = sendFrame(runtime, {
      type: "conversation.open",
      requestId: crypto.randomUUID(),
      conversationId,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  // A conversation the location names: its id is the location's text.
  openRoutedConversation: ([id, routed]) => {
    const conversationId = conversationFromLink(routed);
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    // An id the server would refuse by closing the socket is never sent: the main conversation stays open and the view names it.
    if (conversationId === undefined) return ack(false, BAD_LINK);
    // Nor one the session does not list, such as a chat an older version made: an old bookmark lands on the main one.
    if (
      runtime.conversationOpened &&
      !runtime.state.conversations.some(({ id: listed }) => listed === conversationId)
    ) {
      return ack(false, BAD_LINK);
    }
    runtime.selectedConversation = conversationId;
    dispatch(runtime, { type: "select", conversationId });
    const sent = sendFrame(runtime, {
      type: "conversation.open",
      requestId: crypto.randomUUID(),
      conversationId,
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  loadEarlier: ([id, conversationId]) => {
    const runtime = runtimes.get(id);
    const range = runtime?.windows.get(conversationId)?.earlierRequest();
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (range === undefined) return ack(true);
    const sent = requestPage(runtime, { kind: "earlier", conversationId, request: range }, range);
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  fillGap: ([id, conversationId, after]) => {
    const runtime = runtimes.get(id);
    const window = runtime?.windows.get(conversationId);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const gap = window?.gaps.find((each) => each.after === after);
    const step = gap === undefined ? undefined : window?.gapRequest(gap);
    if (step === undefined) return ack(true);
    const sent = requestPage(runtime, { kind: "gap", conversationId, gap: step.gap }, step.request);
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  createToken: () => createToken(),
  // The screen tells of a failure only it can see, such as a loaded conversation whose transcript stayed hidden.
  reportFailure: ([id, kind, message, route]) => {
    const runtime = runtimes.get(id);
    if (runtime !== undefined && kind === "hidden-transcript") {
      report(kind, message, "", route);
      // This call is one of the app's own turns, so what is held goes out now.
      flushReports(runtime);
    }
    return ack(true);
  },
  // The session's conversations searched for a term: the answer arrives on the socket, under this request's ID.
  searchSession: ([id, term]) => {
    const runtime = runtimes.get(id);
    const failed = (error: string): Found => ({ term, error, truncated: false, results: [] });
    if (runtime === undefined) return failed("The session is not connected");
    // What is searched is what the result names: the term without its outer spaces, at the length the server takes.
    const asked = term.trim().slice(0, MAX_SEARCH_TERM_CHARACTERS);
    if (asked === "") return failed("");
    // Only the latest search is waited for.
    failSearches(runtime);
    const requestId = crypto.randomUUID();
    return new Promise<Found>((settle) => {
      const sent = sendFrame(runtime, { type: "session.search", requestId, term: asked });
      if (sent) runtime.searches.set(requestId, { term: asked, settle });
      else settle(failed(runtime.state.error ?? "The session is not connected"));
    });
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
