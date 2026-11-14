// The session workspace's data: the sessions API, and each session's socket read through the React client's own
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox and protocol.
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { CommandOutbox, type RetriableCommand } from "./shared/client/command-outbox.ts";
import { buildActivity } from "./shared/client/activity-tree.ts";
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
  WORK_STATUS_LABEL,
  conversationLabel,
  itemsByConversation,
  proposalHeading,
  proposalsOf,
  startPrompt,
  workItemDetail,
} from "./shared/client/work-items.ts";
import { normalizeUsername } from "./shared/identity.ts";
import {
  MAX_ENTRY_PAGE,
  MAX_PROMPT_CHARACTERS,
  ROOT_CONVERSATION_ID,
  parseServerEventEnvelope,
  type ClientCommand,
} from "./shared/protocol.ts";
import type { Answer, Result, Sources, StreamSocket } from "./app.contract.d.ts";

// The agent Worker's origin is the build's one setting for people (AGENT_URL); the socket's origin is derived from it
// by scripts/exact-build.mjs, because a grant is read at build time and cannot compute one from the other.
const AGENT: string = import.meta.env.AGENT_URL ?? "";
const SOCKET: string = import.meta.env.AGENT_SOCKET_URL ?? "";
export const grants = `net.fetch ${AGENT}\nnet.websocket ${SOCKET}`;

/** A `conversation.entries` command waiting for its result: the earlier page or the gap it fills. */
type PendingPage = { readonly conversationId: number } & (
  | { readonly kind: "earlier"; readonly request: EntryRequest }
  | { readonly kind: "gap"; readonly gap: TranscriptGap }
);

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
  outbox: CommandOutbox;
  socket: StreamSocket | undefined;
  /** The attempt whose socket is current; frames of an older one are ignored. */
  generation: number;
  open: boolean;
  lost: boolean;
  /** Consecutive attempts that did not stay up, for the backoff; a socket that stayed open for 5 s resets it. */
  failures: number;
  /** The attempt whose failure `failures` already counts, since a failed socket reports an error and a close. */
  countedAttempt: number;
  terminal: boolean;
  failureMessage: string;
  conversationOpened: boolean;
  selectedConversation: number;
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

const listSessions = async (token: string): Promise<Result<"listSessions">> => {
  // A failed or redirected list is never an empty one: the person is told, and gets a way on.
  const failure = (signin: boolean): Result<"listSessions"> => ({
    unauthorized: false,
    signin,
    error: signin ? "" : "Could not load sessions.",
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
    return failure(false);
  }
  if (redirected(response)) return failure(true);
  if (response.status === 401) return { ...failure(false), unauthorized: true, error: "" };
  if (!response.ok) return failure(false);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failure(false);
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
            activeAt:
              "activeAt" in value && typeof value.activeAt === "number" ? value.activeAt : 0,
          },
        ]
      : [],
  );
  return { unauthorized: false, signin: false, error: "", sessions };
};

const createSession = async (token: string): Promise<Result<"createSession">> => {
  const response = await fetch(`${AGENT}/api/sessions`, {
    method: "POST",
    headers: authorized(token),
    redirect: "error",
  });
  if (response.status === 401) return { ok: false, id: "", error: "The token was refused." };
  if (!response.ok)
    return { ok: false, id: "", error: `Creating a session failed (${response.status}).` };
  const body: unknown = await response.json();
  const id =
    typeof body === "object" &&
    body !== null &&
    "sessionId" in body &&
    typeof body.sessionId === "string"
      ? body.sessionId
      : "";
  return id === ""
    ? { ok: false, id: "", error: "The server returned no session." }
    : { ok: true, id, error: "" };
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

const newRuntime = (conversation: number): Runtime => ({
  state: initialSessionState,
  views: new Map(),
  windows: new Map(),
  pages: new Map(),
  outbox: new CommandOutbox(),
  socket: undefined,
  generation: 0,
  open: false,
  lost: false,
  failures: 0,
  countedAttempt: -1,
  terminal: false,
  failureMessage: DEFAULT_FAILURE,
  conversationOpened: false,
  selectedConversation: conversation,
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

const sendFrame = (runtime: Runtime, command: ClientCommand): boolean => {
  const socket = runtime.socket;
  if (socket === undefined || !runtime.open) {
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
    runtime.terminal = true;
    runtime.failureMessage = "Server sent a binary protocol frame.";
    socket.close(3000, "Binary protocol frame");
    return;
  }
  let parsed;
  try {
    parsed = parseServerEventEnvelope(data);
  } catch {
    runtime.terminal = true;
    runtime.failureMessage = "Server sent an invalid protocol frame.";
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
    runtime.terminal = true;
    runtime.failureMessage = parsed.error.message;
  }
  dispatch(runtime, { type: "event", event: parsed });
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
        socket.send(
          JSON.stringify({
            type: "conversation.open",
            requestId: crypto.randomUUID(),
            conversationId,
          } satisfies ClientCommand),
        );
      }
    }
    // Restore the previous watch first; replayed create commands then leave the newest conversation watched.
    runtime.outbox.replay((command) => socket.send(JSON.stringify(command)));
  }
  if (parsed.type === "command.result") {
    const acknowledged = runtime.outbox.acknowledge(parsed);
    if (
      acknowledged !== undefined &&
      parsed.ok &&
      parsed.conversationId !== undefined &&
      (acknowledged.type === "conversation.create" || acknowledged.type === "conversation.fork")
    ) {
      runtime.selectedConversation = parsed.conversationId;
    }
  }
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

const connectionOf = (runtime: Runtime): string =>
  runtime.terminal
    ? "failed"
    : runtime.state.status === "connected"
      ? "live"
      : runtime.lost
        ? "offline"
        : "connecting";

const emptyLive = (status: string): Result<"follow"> => ({
  status,
  retryMs: 0,
  error: "",
  conversations: [],
  active: 0,
  activeLabel: "Conversation",
  loaded: false,
  model: "",
  thinking: "",
  tokens: "",
  cost: "",
  tools: "",
  entries: [],
  newest: 0,
  earlier: false,
  gaps: 0,
  gapEnd: 0,
  queued: [],
  responding: false,
  liveText: "",
  retrying: "",
  compacting: "",
  failure: "",
  typing: "",
  attention: [],
  proposals: [],
  itemStatus: "",
  itemIssue: "",
  itemIssueUrl: "",
  itemPr: false,
  itemPrUrl: "",
  itemGrant: "",
  activityLoaded: false,
  activityCount: 0,
  activityCountLabel: "0 active tasks",
  activityTasks: [],
});

/**
 * The messages the workspace draws, each with the gap right before it (the gap's `after`, else 0). Times go out as
 * instants (`at`): the view tells them on the platform, in the viewer's zone, each at its own offset.
 */
const messagesOf = (
  active: ConversationSnapshot | undefined,
): { messages: Result<"follow">["entries"]; gapEnd: number } => {
  const gaps = active?.gaps ?? [];
  const rows = transcriptRows(active?.entries ?? [], active?.tools ?? [], active?.live != null, {
    now: 0,
    formatTimes: false,
  });
  const messages: Result<"follow">["entries"] = [];
  let next = 0;
  for (const row of rows) {
    const gap = gaps[next];
    const gapBefore = gap !== undefined && gap.after < row.id ? gap.after : 0;
    if (gapBefore !== 0) next += 1;
    messages.push({
      id: row.id,
      role: row.role,
      label: row.label,
      detail: row.detail,
      text: row.text,
      paragraphs: [...row.paragraphs],
      executions: row.executions.map(({ time: _time, ...execution }) => ({
        ...execution,
        paragraphs: [...execution.paragraphs],
        diagnostics: [...execution.diagnostics],
      })),
      at: row.at,
      timeIso: row.timeIso,
      canFork: row.canFork,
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

/** The runtime information of a conversation, as the React client's ConversationDetails words it. */
const detailsOf = (
  active: ConversationSnapshot | undefined,
): Pick<Result<"follow">, "model" | "thinking" | "tokens" | "cost" | "tools"> => {
  if (active === undefined) return { model: "", thinking: "", tokens: "", cost: "", tools: "" };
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
    tools:
      agent?.tools === undefined
        ? "Host default"
        : Array.isArray(agent.tools)
          ? agent.tools.length === 0
            ? "None"
            : agent.tools.join(", ")
          : `Host default except ${agent.tools.remove.join(", ")}`,
  };
};

const statusOf = (item: { status: keyof typeof WORK_STATUS_LABEL } | undefined): string =>
  item === undefined ? "" : WORK_STATUS_LABEL[item.status];

const snapshotOf = (runtime: Runtime | undefined): Result<"follow"> => {
  if (runtime === undefined) return emptyLive("connecting");
  const state = runtime.state;
  const active =
    state.activeConversationId === undefined
      ? undefined
      : state.snapshots[state.activeConversationId];
  const { messages, gapEnd } = messagesOf(active);
  const items = itemsByConversation(state.workItems);
  const activeItem = items.get(state.activeConversationId ?? 0);
  const detail = activeItem === undefined ? undefined : workItemDetail(activeItem);
  const activity = buildActivity(state.activity, { wakeTimes: false });
  const activeSummary = state.conversations.find(({ id }) => id === state.activeConversationId);
  return {
    activeLabel:
      activeSummary === undefined
        ? "Conversation"
        : conversationLabel(activeSummary, activeItem, items.size > 0),
    ...detailsOf(active),
    status: connectionOf(runtime),
    retryMs: retryDelay(runtime.failures),
    error: state.error ?? "",
    conversations: state.conversations.map((conversation) => ({
      id: conversation.id,
      label: conversationLabel(conversation, items.get(conversation.id), items.size > 0),
      status: statusOf(items.get(conversation.id)),
    })),
    active: state.activeConversationId ?? 0,
    loaded: active !== undefined,
    entries: messages,
    newest: messages.at(-1)?.id ?? 0,
    earlier: active?.earlier ?? false,
    gaps: active?.gaps.length ?? 0,
    gapEnd,
    queued: (active?.queued ?? []).map(({ submissionId, text }) => ({
      id: submissionId,
      paragraphs: splitParagraphs(text),
    })),
    responding: active?.live != null,
    liveText: active?.live?.text ?? "",
    retrying: active?.live?.retry?.error ?? "",
    compacting: compactionLabel(active?.compactions ?? []),
    failure:
      active?.failure === undefined
        ? ""
        : `${active.failure.kind} failed: ${active.failure.message}`,
    typing: typingLabel(active?.typing ?? []),
    // What waits for a person: the items that need them, in the order the session lists them.
    attention: state.workItems
      .filter((item) => item.status === "needs-human")
      .map((item) => ({
        conversationId: item.conversationId,
        label: conversationLabel({ id: item.conversationId }, item, true),
      })),
    proposals: proposalsOf(state.workItems).map((proposal) => ({
      id: proposal.id,
      heading: proposalHeading(proposal),
      plan: proposal.plan ?? "",
      prompt: startPrompt(proposal),
    })),
    itemStatus: detail?.status ?? "",
    itemIssue: detail?.issue ?? "",
    itemIssueUrl: detail?.issueUrl ?? "",
    itemPr: detail?.hasPr ?? false,
    itemPrUrl: detail?.prUrl ?? "",
    itemGrant: detail?.grant ?? "",
    activityLoaded: activity.loaded,
    activityCount: activity.count,
    activityCountLabel: activity.countLabel,
    activityTasks: activity.rows.map((row) => ({
      id: row.id,
      depth: row.depth,
      kind: row.kind,
      status: row.sleep === undefined ? row.status : "Sleeping until",
      wakeAt: row.sleep?.until ?? 0,
      after: row.sleep === undefined ? "" : ` · ${row.sleep.phase}`,
      blocked: row.blocked,
      conversationId: row.conversationId,
      owner: row.owner === undefined ? "" : ` · Owner task #${row.owner}`,
      background: row.background,
      aborting: row.aborting,
      owns: [...row.owns],
    })),
  };
};

const ack = (ok: boolean, error = ""): Result<"submitPrompt"> => ({ ok, error });

const follow = (
  id: string,
  token: string,
  username: string,
  attempt: number,
  deepLink: string,
): Promise<Result<"follow">> => {
  // The conversation a link names is opened with the session's first snapshot, when the React client accepts it.
  const linked = conversationFromLink(deepLink === "" ? null : deepLink);
  let runtime = runtimes.get(id);
  if (runtime === undefined) {
    runtime = newRuntime(linked ?? ROOT_CONVERSATION_ID);
    runtimes.set(id, runtime);
  }
  const current = runtime;
  const query = new URLSearchParams({ username });
  // The browser's socket cannot set headers, so the device token rides in the query.
  if (token !== "") query.set("token", token);
  // A WebSocket is a fetch of a ws: URL with exactStream, opened synchronously.
  return fetch(`${SOCKET}/api/sessions/${encodeURIComponent(id)}?${query.toString()}`, {
    exactStream(event, socket) {
      if (event.type === "open") {
        // A newer attempt supersedes an older one.
        current.generation = attempt;
        current.socket = socket;
        current.open = true;
        current.lost = false;
        current.conversationOpened = false;
        dispatch(current, { type: "connection", status: "connected" });
        dispatch(current, { type: "clear-error" });
        return snapshotOf(current);
      }
      if (attempt < current.generation) return snapshotOf(current);
      if (event.type === "message" && socket !== undefined) {
        receive(current, socket, event.data);
        return snapshotOf(current);
      }
      if (event.type === "close" || event.type === "error") {
        current.open = false;
        current.pages.clear();
        if (event.type === "close" && terminalProtocolClose(event.code ?? 0)) {
          current.terminal = true;
          const reason = event.reason ?? "";
          if (current.failureMessage === DEFAULT_FAILURE && reason.length > 0) {
            current.failureMessage = reason;
          }
        }
        if (current.terminal) {
          current.outbox.clear();
          dispatch(current, { type: "connection", status: "failed" });
          dispatch(current, { type: "error", message: current.failureMessage });
        } else {
          // Every failed attempt counts once, whether it opened or not, so the delay grows to its ceiling.
          if (current.countedAttempt !== attempt) {
            current.failures += 1;
            current.countedAttempt = attempt;
          }
          current.lost = true;
          dispatch(current, { type: "connection", status: "connecting" });
        }
        return snapshotOf(current);
      }
      return snapshotOf(current);
    },
  });
};

const sources: Sources = {
  listSessions: ([token]) => listSessions(token),
  createSession: ([token]) => createSession(token),
  loadIdentity: ([token, stored]) => loadIdentity(token, stored),
  retryList: () => ack(true),
  // A socket that stayed open for 5 s starts the backoff over (partysocket's minUptime); one that dropped sooner does not.
  confirmOpen: ([id, attempt]) => {
    const runtime = runtimes.get(id);
    if (runtime !== undefined && runtime.open && runtime.generation === attempt)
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
  follow: ([id, token, username, attempt, deepLink]) =>
    follow(id, token, username, attempt, deepLink),
  // Answers once the server acknowledges the prompt (command.result), as usePiSession's submitPrompt does.
  submitPrompt: ([id, conversationId, content]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    if (content.trim().length === 0) {
      dispatch(runtime, { type: "error", message: "A prompt must contain text" });
      return ack(false, "A prompt must contain text");
    }
    if (content.length > MAX_PROMPT_CHARACTERS) {
      const message = `A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`;
      dispatch(runtime, { type: "error", message });
      return ack(false, message);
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
        },
        accepted,
      );
    });
  },
  setTyping: ([id, conversationId, typing]) => {
    const runtime = runtimes.get(id);
    if (runtime?.socket !== undefined && runtime.open) {
      runtime.socket.send(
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
  createConversation: ([id]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendRetriable(runtime, {
      type: "conversation.create",
      requestId: crypto.randomUUID(),
    });
    return ack(sent, sent ? "" : (runtime.state.error ?? ""));
  },
  // A fork starts a conversation from an entry; the server's result makes it the watched one, as for a new one.
  forkConversation: ([id, conversationId, entryId]) => {
    const runtime = runtimes.get(id);
    if (runtime === undefined) return ack(false, "The session is not connected");
    const sent = sendRetriable(runtime, {
      type: "conversation.fork",
      requestId: crypto.randomUUID(),
      conversationId,
      entryId,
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
  // Leaving a session releases its runtime; Exact closes the socket itself when the stream is let go.
  leave: ([id]) => {
    const runtime = runtimes.get(id);
    if (runtime !== undefined) {
      runtime.outbox.clear();
      runtimes.delete(id);
    }
    return ack(true);
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
