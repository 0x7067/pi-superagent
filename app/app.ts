// The repository session's data: the sessions API (which lists the one session, or none), and its socket read through the shared
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox, work capsules, and protocol.
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { CommandOutbox, type RetriableCommand } from "./shared/client/command-outbox.ts";
import { buildActivity, type ActivityUnit } from "./shared/client/activity-tree.ts";
import { conversationFromLink } from "./shared/client/conversation-link.ts";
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
  stepVerb,
  summarizeWorkCapsule,
  toolTarget,
} from "./shared/client/work-capsules.ts";
import { normalizeUsername } from "./shared/identity.ts";
import {
  completeImageBytes,
  imagePixels,
  IMAGE_PROBLEMS,
  MAX_IMAGE_SIDE,
  sniffImageBytes,
} from "./shared/image.ts";
import {
  IMAGE_REFUSALS,
  IMAGE_TYPES,
  MAX_ENTRY_PAGE,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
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
  type ImageType,
  type PromptImage,
  type ScheduledRun,
  type ScheduledSummary,
  type SearchMatch,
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

const origin = import.meta.env.FIXTURE_URL ?? "https://backend.invalid";
const socketOrigin = origin.replace(/^http/, "ws");
const socketGrant = import.meta.env.FIXTURE_SOCKET_URL ?? "wss://backend.invalid";
const BUILD: string = import.meta.env.APP_BUILD ?? "unnamed";
// The microphone records a voice note into app:/tmp, which the upload reads from disk (src/voice-route.ts).
export const grants = `net.fetch ${origin}\nnet.websocket ${socketGrant}\nfs.read app:/tmp\nfs.write app:/tmp\nfs.read app:/data\nfs.write app:/data\ndevice.microphone purpose.microphone`;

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

const authorized = (token: string): Record<string, string> =>
  token === "" ? {} : { authorization: `Bearer ${token}` };

const titleOf = (title: unknown): string =>
  typeof title === "string" && title !== "" ? title : "Untitled session";

const redirected = (response: Response): boolean =>
  response.status === 0 || (response.status >= 300 && response.status < 400);

type ListState = "ok" | "none" | "token" | "signin" | "error";

/**
 * The API of a scope: "" is the repository's workspace and `ws:<uuid>` a workspace a person created, which answers the
 * same calls under its own path.
 */
const WORKSPACE_SCOPE = "ws:";
const scopeApi = (scope: string): string =>
  scope.startsWith(WORKSPACE_SCOPE)
    ? `/api/workspaces/${encodeURIComponent(scope.slice(WORKSPACE_SCOPE.length))}`
    : "/api";

/** The workspaces a person created, and the repository's workspace when the deployment serves one. */
const listWorkspaces = async (token: string): Promise<Result<"listWorkspaces">> => {
  const failure = (state: Exclude<ListState, "ok" | "none">): Result<"listWorkspaces"> => ({
    state,
    repository: "",
    workspaces: [],
  });
  let response: Response;
  try {
    response = await fetch(`${origin}/api/workspaces`, {
      headers: authorized(token),
      redirect: "manual",
    });
  } catch {
    return failure("error");
  }
  if (redirected(response)) return failure("signin");
  if (response.status === 401) return failure("token");
  if (!response.ok) return failure("error");
  const body: unknown = await response.json().catch(() => undefined);
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const repository =
    typeof record.repository === "object" && record.repository !== null
      ? (record.repository as Record<string, unknown>)
      : {};
  const listed = Array.isArray(record.workspaces) ? (record.workspaces as unknown[]) : [];
  return {
    state: "ok",
    repository: typeof repository.name === "string" ? repository.name : "",
    workspaces: listed.flatMap((value) =>
      typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
        ? [
            {
              id: value.id,
              title:
                "title" in value && typeof value.title === "string" && value.title !== ""
                  ? value.title
                  : "New workspace",
            },
          ]
        : [],
    ),
  };
};

/** Creates a workspace that serves no repository. The client names it, so a repeated request makes one. */
const createWorkspace = async (token: string): Promise<Result<"createWorkspace">> => {
  const generic = "Could not create a workspace.";
  try {
    const response = await fetch(`${origin}/api/workspaces`, {
      method: "POST",
      headers: { ...authorized(token), "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID() }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    const workspace =
      typeof body === "object" && body !== null && "workspace" in body
        ? (body.workspace as Record<string, unknown> | null)
        : null;
    const id = typeof workspace?.id === "string" ? workspace.id : "";
    if (!response.ok || id === "") {
      const message =
        typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
      return {
        ok: false,
        id: "",
        error: typeof message === "string" && message !== "" ? message : generic,
      };
    }
    return { ok: true, id, error: "" };
  } catch {
    return { ok: false, id: "", error: generic };
  }
};

/**
 * Deletes the workspace a person created that `scope` names, and everything it holds. The Worker answers 200 once
 * nothing of it is left and 202 while it finishes in the background; a workspace already deleted is not found, which
 * is the same outcome for the person.
 */
const deleteWorkspace = async (
  token: string,
  scope: string,
): Promise<Result<"deleteWorkspace">> => {
  const generic = "Could not delete this workspace.";
  if (!scope.startsWith(WORKSPACE_SCOPE)) return { ok: false, error: generic };
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}`, {
      method: "DELETE",
      headers: authorized(token),
      redirect: "error",
    });
    if (response.ok || response.status === 404) return { ok: true, error: "" };
    const body: unknown = await response.json().catch(() => undefined);
    const message =
      typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
    return { ok: false, error: typeof message === "string" && message !== "" ? message : generic };
  } catch {
    return { ok: false, error: generic };
  }
};

const listSessions = async (token: string, scope: string): Promise<Result<"listSessions">> => {
  const failure = (state: Exclude<ListState, "ok">): Result<"listSessions"> => ({
    state,
    sessions: [],
  });
  let response: Response;
  try {
    response = await fetch(`${origin}${scopeApi(scope)}/sessions`, {
      headers: authorized(token),
      redirect: "manual",
    });
  } catch {
    return failure("error");
  }
  if (redirected(response)) return failure("signin");
  if (response.status === 401) return failure("token");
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
  const sessions = listed.flatMap((value: unknown) =>
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
      ? [
          {
            id: value.id,
            title: titleOf("title" in value ? value.title : undefined),
            repo: "repo" in value && typeof value.repo === "string" ? value.repo : "",
            activeAt:
              "activeAt" in value && typeof value.activeAt === "number" ? value.activeAt : 0,
          },
        ]
      : [],
  );
  return sessions.length === 0 ? failure("none") : { state: "ok", sessions };
};

/** The config override as the API states it, and as the config sheet shows it. */
type ConfigView = {
  ok: boolean;
  error: string;
  fileKeys: string;
  fileProblem: string;
  override: string;
  keys: string;
  by: string;
  at: number;
};

const emptyConfig = (error = ""): ConfigView => ({
  ok: false,
  error,
  fileKeys: "",
  fileProblem: "",
  override: "",
  keys: "",
  by: "",
  at: 0,
});

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const listOf = (value: unknown): string =>
  Array.isArray(value) ? value.filter((each) => typeof each === "string").join(", ") : "";

const configOf = (body: unknown): ConfigView => {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const file =
    typeof record.file === "object" && record.file !== null
      ? (record.file as Record<string, unknown>)
      : {};
  const override =
    typeof record.override === "object" && record.override !== null
      ? (record.override as Record<string, unknown>)
      : {};
  return {
    ok: record.ok !== false && record.error === undefined,
    error: textOf(record.error),
    fileKeys: listOf(file.keys),
    fileProblem: textOf(file.problem),
    override: textOf(override.text),
    keys: listOf(override.keys),
    by: textOf(override.by),
    at: typeof override.at === "number" ? override.at : 0,
  };
};

/** The override in force, and the file's keys it may name. */
const readConfig = async (token: string, scope: string): Promise<ConfigView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/config`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (!response.ok) return emptyConfig("Could not read the session's config.");
    return configOf(await response.json());
  } catch {
    return emptyConfig("Could not read the session's config.");
  }
};

/** Writes the override, or clears it: the Worker refuses one a decision could not read. */
const writeConfig = async (
  token: string,
  scope: string,
  method: "PUT" | "DELETE",
  text: string,
): Promise<ConfigView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/config`, {
      method,
      headers: {
        ...authorized(token),
        ...(method === "PUT" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "PUT" ? { body: JSON.stringify({ text }) } : {}),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const stated = configOf(body);
      return { ...emptyConfig(stated.error || "The override was refused."), ...stated, ok: false };
    }
    // The answer states what is in force; the file's keys come with the next read.
    return { ...emptyConfig(), ...configOf(body), ok: true };
  } catch {
    return emptyConfig("Could not reach the session.");
  }
};

/** What a write of the weekly pool answered, as the config sheet shows it. */
type SpendWrite = { ok: boolean; error: string };

/** Sets the workspace's weekly pool, or clears it with `undefined`: the Worker refuses one out of its range. */
const writeSpend = async (
  token: string,
  scope: string,
  usd: number | undefined,
): Promise<SpendWrite> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/spend`, {
      method: usd === undefined ? "DELETE" : "PUT",
      headers: {
        ...authorized(token),
        ...(usd === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(usd === undefined ? {} : { body: JSON.stringify({ usd }) }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok) return { ok: true, error: "" };
    const stated =
      typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
    return {
      ok: false,
      error: typeof stated === "string" && stated !== "" ? stated : "The pool was refused.",
    };
  } catch {
    return { ok: false, error: "Could not reach the session." };
  }
};

/** Dollars as a person types them, with or without the sign: `50`, `$12.50`; `undefined` for anything else. */
const dollarsOf = (text: string): number | undefined => {
  const trimmed = text.trim().replace(/^\$\s*/u, "");
  const usd = trimmed === "" ? Number.NaN : Number(trimmed);
  return Number.isFinite(usd) ? usd : undefined;
};
/** The workspace's computer as Settings → Computer shows it (src/computer-route.ts). */
type MachineView = Result<"readMachine">;

const emptyMachine = (error = ""): MachineView => ({
  ok: false,
  error,
  used: "",
  total: "",
  percent: 0,
  running: "",
  notice: "",
  unrestored: "",
  serversDown: "",
});

/** Bytes as src/computer.ts says them: `4.1 GB`, `730.0 MB`, `12 KB`. */
const sizeWords = (bytes: number): string =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1e3)} KB`;

const machineOf = (body: unknown, notice = ""): MachineView => {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const disk =
    typeof record.disk === "object" && record.disk !== null
      ? (record.disk as Record<string, unknown>)
      : undefined;
  const used = typeof disk?.used === "number" ? disk.used : undefined;
  const total = typeof disk?.total === "number" ? disk.total : undefined;
  const error = textOf(record.error);
  return {
    ok: error === "",
    error,
    used: used === undefined || total === undefined ? "" : sizeWords(used),
    total: used === undefined || total === undefined ? "" : sizeWords(total),
    percent:
      used === undefined || total === undefined || total <= 0
        ? 0
        : Math.round((used / total) * 100),
    running: record.running === "recover" || record.running === "reset" ? record.running : "",
    notice,
    unrestored: "",
    serversDown: "",
  };
};

/** The computer's disk and the action under way. */
const readMachine = async (token: string, scope: string): Promise<MachineView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/machine`, {
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return emptyMachine(
        textOf((body as { error?: unknown })?.error) || "Could not read the computer.",
      );
    return machineOf(body);
  } catch {
    return emptyMachine("Could not reach the session.");
  }
};

/** Recovers or resets the computer, then reads it again: the sheet shows what the action did and the disk after it. */
const controlMachine = async (
  token: string,
  scope: string,
  action: string,
): Promise<MachineView> => {
  if (action !== "recover" && action !== "reset") return emptyMachine("Choose Recover or Reset.");
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/machine/${action}`, {
      method: "POST",
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    const record =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (!response.ok || record.ok !== true)
      return emptyMachine(textOf(record.error) || "The computer was not changed.");
    const ended = typeof record.ended === "number" ? record.ended : 0;
    const unrestored = Array.isArray(record.unrestored)
      ? record.unrestored.filter((each): each is string => typeof each === "string")
      : [];
    const serversDown = Array.isArray(record.serversDown)
      ? record.serversDown.filter((each): each is string => typeof each === "string")
      : [];
    const notice =
      action === "reset"
        ? unrestored.length === 0
          ? "Reset: the computer was erased, its saved skills written back."
          : "Reset: the computer was erased."
        : `Recovered: ${ended === 1 ? "1 command, shell or server" : `${ended} commands, shells and servers`} ended, and the files stayed.`;
    const after = await readMachine(token, scope);
    return {
      ...after,
      notice,
      unrestored: unrestored.join(", "),
      serversDown: serversDown.join(", "),
    };
  } catch {
    return emptyMachine("Could not reach the session.");
  }
};

/** The workspace's webhook routines as a bot's details list them (src/trigger-routes.ts): never a key. */
type HooksView = Result<"readHooks">;

const hooksOf = (body: unknown): HooksView["hooks"] => {
  const listed = (body as { triggers?: unknown } | undefined)?.triggers;
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((each: unknown) => {
    const hook = typeof each === "object" && each !== null ? (each as Record<string, unknown>) : {};
    return typeof hook.id === "string" &&
      typeof hook.conversationId === "number" &&
      typeof hook.instruction === "string" &&
      typeof hook.url === "string"
      ? [
          {
            id: hook.id,
            conversation: hook.conversationId,
            instruction: hook.instruction,
            url: hook.url,
            at: typeof hook.createdAt === "number" ? hook.createdAt : 0,
          },
        ]
      : [];
  });
};

/** The workspace's webhook routines; `id` deletes that one first, and the list answers as it is after. */
const hooksCall = async (token: string, instance: string, id?: string): Promise<HooksView> => {
  const failed = (error: string): HooksView => ({ ok: false, error, hooks: [] });
  try {
    if (id !== undefined) {
      const deleted = await fetch(
        `${origin}${instanceApi(instance)}/triggers/${encodeURIComponent(id)}`,
        { method: "DELETE", headers: authorized(token), redirect: "error" },
      );
      const body: unknown = await deleted.json().catch(() => undefined);
      if (!deleted.ok && deleted.status !== 404)
        return failed(
          textOf((body as { error?: unknown })?.error) || "The routine was not deleted.",
        );
    }
    const response = await fetch(`${origin}${instanceApi(instance)}/triggers`, {
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return failed(textOf((body as { error?: unknown })?.error) || "Could not read the routines.");
    return { ok: true, error: "", hooks: hooksOf(body) };
  } catch {
    return failed("Could not reach the session.");
  }
};

/** Bytes as base64, a chunk at a time so a large picture does not overflow the call stack. */
const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

/**
 * A still of the bot's screen for its details panel, as a picture the app shows inline: read with the person's own
 * sign-in, so a device token reaches it as a cookie does. The Worker answers 204 while the screen shows nothing, and
 * the read never starts the browser (src/browser.ts).
 */
const readStill = async (
  token: string,
  instance: string,
  chat: number,
): Promise<Result<"readStill">> => {
  try {
    const response = await fetch(`${computerBase(scope)}still?chat=${chat}`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (response.status === 204 || !response.ok) return { ok: response.ok, src: "" };
    const type = response.headers.get("Content-Type") ?? "image/jpeg";
    return {
      ok: true,
      src: `data:${type};base64,${base64Of(new Uint8Array(await response.arrayBuffer()))}`,
    };
  } catch {
    return { ok: false, src: "" };
  }
};

/** A POST to the workspace's browser, with the person's sign-in: its JSON answer, or why it failed. */
const browserPost = async (
  token: string,
  instance: string,
  path: string,
  body: unknown,
): Promise<{ readonly ok: boolean; readonly body: Record<string, unknown> }> => {
  const response = await fetch(`${computerBase(scope)}${path}`, {
    method: "POST",
    headers: { ...authorized(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
  });
  const answer: unknown = await response.json().catch(() => undefined);
  return {
    ok: response.ok,
    body: typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {},
  };
};

/**
 * The live screen as it opens on a bot: its screen put in front, so the person never acts on another bot's page, and
 * a demonstration under way read back, so Teach a task picks up where it is.
 */
const openScreen = async (
  token: string,
  instance: string,
  chat: number,
): Promise<Result<"openScreen">> => {
  const failed = (error: string): Result<"openScreen"> => ({
    ok: false,
    error,
    recordingAt: 0,
    recordingBot: 0,
  });
  try {
    const shown = await browserPost(token, instance, "show", { chat });
    if (!shown.ok) return failed(textOf(shown.body.error) || "The screen did not open.");
    const status = await fetch(`${computerBase(scope)}status`, {
      headers: authorized(token),
      redirect: "error",
    });
    const recording = (
      (await status.json().catch(() => undefined)) as {
        recording?: { startedAt?: unknown; bot?: unknown };
      }
    )?.recording;
    return {
      ok: true,
      error: "",
      recordingAt: typeof recording?.startedAt === "number" ? recording.startedAt : 0,
      recordingBot: typeof recording?.bot === "number" ? recording.bot : 0,
    };
  } catch {
    return failed("Could not reach the computer.");
  }
};

/**
 * Teach a task on a bot's screen (src/teach.ts): `start` records, `stop` hands the recording to the bot with what the
 * person said it shows, and `cancel` drops it unhanded.
 */
const teachTask = async (
  token: string,
  instance: string,
  chat: number,
  what: string,
  description: string,
): Promise<Result<"teach">> => {
  const answer = (fields: Partial<Result<"teach">>): Result<"teach"> => ({
    ok: true,
    error: "",
    startedAt: 0,
    steps: 0,
    ...fields,
  });
  const path =
    what === "start"
      ? "record"
      : what === "stop"
        ? "record/stop"
        : what === "cancel"
          ? "record/cancel"
          : "";
  if (path === "") return answer({ ok: false, error: "Start, stop or cancel a recording." });
  try {
    const sent = await browserPost(
      token,
      instance,
      path,
      what === "stop" ? { chat, description } : { chat },
    );
    if (!sent.ok)
      return answer({
        ok: false,
        error: textOf(sent.body.error) || "That did not work. Try again.",
      });
    return answer({
      startedAt: typeof sent.body.startedAt === "number" ? sent.body.startedAt : 0,
      steps: typeof sent.body.steps === "number" ? sent.body.steps : 0,
    });
  } catch {
    return answer({ ok: false, error: "Could not reach the computer." });
  }
};

/** The workspace's apps as the Settings sheet lists them (src/workspace-apps.ts): names and hosts, never a credential. */
type AppsView = Result<"readApps">;

const emptyApps = (error = ""): AppsView => ({
  ok: false,
  error,
  ready: true,
  connectors: [],
  servers: [],
  logins: [],
  slackUrl: "",
  slackConfigured: false,
  slackReplies: false,
  slackBot: "",
  slackBots: [],
});

const recordsOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (each): each is Record<string, unknown> => typeof each === "object" && each !== null,
      )
    : [];

const appsOf = (body: unknown): AppsView => {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const slack =
    typeof record.slack === "object" && record.slack !== null
      ? (record.slack as Record<string, unknown>)
      : {};
  return {
    ok: true,
    error: "",
    ready: record.ready !== false,
    connectors: recordsOf(record.connectors).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.label),
      detail: listOf(each.hosts),
    })),
    servers: recordsOf(record.mcp).map((each) => {
      const tools = Array.isArray(each.tools) ? each.tools.length : 0;
      return {
        id: textOf(each.id),
        title: textOf(each.name),
        detail: `${textOf(each.url)} · ${tools === 1 ? "1 tool" : `${tools} tools`}`,
      };
    }),
    logins: recordsOf(record.logins).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.site),
      detail: `${textOf(each.username)}${each.totp === true ? " · one-time code" : ""}`,
    })),
    // Slack (src/slack.ts): the events URL, whether it is set up, and the bot that answers, by id as text.
    slackUrl: textOf(slack.url),
    slackConfigured: slack.configured === true,
    slackReplies: slack.replies === true,
    slackBot: typeof slack.bot === "number" ? String(slack.bot) : "",
    slackBots: recordsOf(slack.bots).map((each) => ({
      id: typeof each.id === "number" ? String(each.id) : "",
      title: textOf(each.name),
      detail: "",
    })),
  };
};

/** One call of the apps API, answered with the sheet's new state or the Worker's refusal in its own words. */
const appsCall = async (
  token: string,
  scope: string,
  path: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    body?: Record<string, string | number | boolean | undefined>;
  },
): Promise<AppsView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/apps${path}`, {
      method: init.method,
      headers: {
        ...authorized(token),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error =
        typeof body === "object" && body !== null
          ? textOf((body as { error?: unknown }).error)
          : "";
      return emptyApps(error || "The Worker refused that.");
    }
    return appsOf(body);
  } catch {
    return emptyApps("Could not reach the session.");
  }
};

const blankless = (value: string): string | undefined => (value.trim() === "" ? undefined : value);

/**
 * A change the sheet asks for: `what` is the kind being added (github, slack, http, mcp, login), or a removal or a
 * refresh with the item's id in `first`; for Slack, its signing secret in `secret` or the answering bot's id in `first`.
 */
const changeApps = (
  token: string,
  scope: string,
  what: string,
  first: string,
  second: string,
  secret: string,
  extra: string,
): Promise<AppsView> => {
  switch (what) {
    case "github":
    case "slack":
      return appsCall(token, scope, "/connectors", {
        method: "POST",
        body: { kind: what, credential: secret },
      });
    case "http":
      return appsCall(token, scope, "/connectors", {
        method: "POST",
        body: {
          kind: "http",
          label: first,
          host: second,
          credential: secret,
          header: blankless(extra),
        },
      });
    case "mcp":
      return appsCall(token, scope, "/mcp", {
        method: "POST",
        body: { name: first, url: second, token: blankless(secret) },
      });
    case "login":
      return appsCall(token, scope, "/logins", {
        method: "POST",
        body: { site: first, username: second, password: secret, totp: blankless(extra) },
      });
    case "slack-secret":
      return appsCall(token, scope, "/slack", {
        method: "POST",
        body: { signingSecret: secret },
      });
    case "slack-bot":
      return appsCall(token, scope, "/slack", { method: "POST", body: { bot: Number(first) } });
    case "remove-slack":
      return appsCall(token, scope, "/slack", { method: "DELETE" });
    case "remove-connector":
      return appsCall(token, scope, `/connectors/${encodeURIComponent(first)}`, {
        method: "DELETE",
      });
    case "remove-mcp":
      return appsCall(token, scope, `/mcp/${encodeURIComponent(first)}`, { method: "DELETE" });
    case "remove-login":
      return appsCall(token, scope, `/logins/${encodeURIComponent(first)}`, {
        method: "DELETE",
      });
    case "refresh-mcp":
      return appsCall(token, scope, `/mcp/${encodeURIComponent(first)}/refresh`, {
        method: "POST",
      });
    default:
      return Promise.resolve(emptyApps(`Nothing to add as ${what}.`));
  }
};

/** A Secure Form's answer: a login's fields, a key, or a refusal. It goes over HTTPS, never into the chat. */
const answerForm = (
  token: string,
  scope: string,
  id: string,
  kind: string,
  first: string,
  second: string,
  third: string,
): Promise<AppsView> =>
  appsCall(token, scope, `/forms/${encodeURIComponent(id)}`, {
    method: "POST",
    body:
      kind === "decline"
        ? { decline: true }
        : kind === "login"
          ? { username: first, password: second, totp: blankless(third) }
          : { value: second },
  });

const createToken = async (): Promise<Result<"createToken">> => {
  const generic = "Could not create a device token.";
  try {
    const response = await fetch(`${origin}/api/tokens`, { method: "POST", redirect: "error" });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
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

/** The person's devices as the Devices sheet lists them (src/device-routes.ts). */
type DevicesView = Result<"readDevices">;

const devicesOf = (body: unknown): DevicesView => {
  const listed =
    typeof body === "object" && body !== null && "devices" in body && Array.isArray(body.devices)
      ? (body.devices as unknown[])
      : [];
  const number = (value: unknown): number => (typeof value === "number" ? value : 0);
  return {
    ok: true,
    error: "",
    devices: listed.flatMap((each) => {
      if (typeof each !== "object" || each === null) return [];
      const device = each as Record<string, unknown>;
      if (typeof device.id !== "string" || device.id === "") return [];
      return [
        {
          id: device.id,
          label: typeof device.label === "string" ? device.label : "",
          issuedAt: number(device.issuedAt),
          expiresAt: number(device.expiresAt),
          lastUsedAt: number(device.lastUsedAt),
          current: device.current === true,
          older: device.older === true,
        },
      ];
    }),
  };
};

/** A devices call: the list it answers, or the Worker's reason in a person's words. */
const devicesCall = async (
  token: string,
  path: string,
  method: "GET" | "DELETE",
  failure: string,
): Promise<DevicesView> => {
  try {
    const response = await fetch(`${origin}/api/devices${path}`, {
      method,
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return {
        ok: false,
        error: textOf((body as { error?: unknown })?.error) || failure,
        devices: [],
      };
    return devicesOf(body);
  } catch {
    return { ok: false, error: failure, devices: [] };
  }
};

const loadIdentity = async (
  token: string,
  scope: string,
  stored: string,
): Promise<Result<"loadIdentity">> => {
  if (stored !== "") return { name: "" };
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/identity`, {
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
    (parsed.command === "conversation.manage" || parsed.command === "approval.decide")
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

// ---- Image preparation (picker, paste, and drag-and-drop).

const MAX_IMAGE_DIMENSION = 1280;

const imageType = (type: string): ImageType | undefined =>
  IMAGE_TYPES.find((each) => each === type);

const basenameOf = (path: string): string => path.split("/").at(-1) ?? "image";

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
};

/**
 * Where a prepared image lives: the app's durable store, not the temporary one. A message's image is read once, when it
 * is sent, but a draft's image outlives the page that attached it, so the bytes wait where a reload cannot sweep them.
 */
const UPLOADS = "app:/data/uploads";

const refusedShot = (error: string): Result<"prepareShot"> => ({
  ok: false,
  error,
  path: "",
  type: "",
  name: "",
  bytes: 0,
});

/**
 * A shot prepared for sending, or why it cannot be sent. The bytes decide the type, never the file's name or the type
 * the picker reported: one the model takes passes unchanged, and any other image, or one too large, is re-encoded once
 * to a type and size it takes. A file that is not an image at all, or is cut short, is refused here, where it was
 * attached, in plain words.
 */
const prepareSingleImage = async (
  path: string,
  name: string,
  count: number,
  storage: Storage,
): Promise<Result<"prepareShot">> => {
  if (count >= MAX_IMAGES_PER_MESSAGE) return refusedShot(IMAGE_REFUSALS.count);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await storage.fs.readFile(path));
  } catch {
    return refusedShot("That file could not be read.");
  }
  const data = toBase64(bytes);
  const kind = sniffImageBytes(data);
  if (kind === undefined) return refusedShot(IMAGE_PROBLEMS.unreadable.refusal);
  const whole = completeImageBytes(data, kind);
  const pixels = imagePixels(data, kind);
  const sendable = imageType(kind);
  const tooLarge =
    pixels === undefined || pixels.width > MAX_IMAGE_SIDE || pixels.height > MAX_IMAGE_SIDE;
  if (whole && !tooLarge && sendable !== undefined && bytes.length <= MAX_IMAGE_BYTES) {
    // The bytes are already what the model takes, so the file is copied rather than re-encoded: the picked one belongs
    // to the picker, and a draft must not point into it.
    const kept = `${UPLOADS}/${crypto.randomUUID()}${sendable === "image/png" ? ".png" : ".jpg"}`;
    try {
      await storage.fs.mkdir(UPLOADS).catch(() => undefined);
      await storage.fs.writeFile(kept, bytes);
      return { ok: true, error: "", path: kept, type: sendable, name, bytes: bytes.length };
    } catch {
      // A store that cannot hold the copy still sends the message: the person's file is readable where it lies.
      return { ok: true, error: "", path, type: sendable, name, bytes: bytes.length };
    }
  }
  // The image the model gets is the re-encoded one: a smaller picture, in a type it takes, is what the message stores.
  const png = kind === "image/png";
  const to = `${UPLOADS}/${crypto.randomUUID()}${png ? ".png" : ".jpg"}`;
  try {
    await storage.fs.mkdir(UPLOADS).catch(() => undefined);
    const out = await storage.fs.compressImage(path, to, {
      maxDimension: MAX_IMAGE_DIMENSION,
      maxBytes: MAX_IMAGE_BYTES,
      ...(png ? { type: "image/png" as const } : {}),
    });
    return { ok: true, error: "", path: out.path, type: out.type, name, bytes: out.size };
  } catch {
    if (!whole || pixels === undefined) return refusedShot(IMAGE_PROBLEMS.broken.refusal);
    if (tooLarge) return refusedShot(IMAGE_PROBLEMS.huge.refusal);
    // A GIF is a type the model reads, so what failed is turning it into the smaller still picture a message carries.
    return refusedShot(sendable === undefined ? IMAGE_REFUSALS.convert : IMAGE_REFUSALS.size);
  }
};

const preparePicked = async (
  [path, name, count]: Args<"prepareShot">,
  _store: Store,
  storage: Storage,
): Promise<Result<"prepareShot">> => prepareSingleImage(path, name, count, storage);

const prepareFiles = async (
  [paths, existingCount]: Args<"prepareFiles">,
  _store: Store,
  storage: Storage,
): Promise<Result<"prepareFiles">> => {
  const shots: Result<"prepareFiles">["shots"] = [];
  let error = "";
  let count = existingCount;
  for (const path of paths) {
    const res = await prepareSingleImage(path, basenameOf(path), count, storage);
    if (res.ok) {
      shots.push({ path: res.path, type: res.type, name: res.name, bytes: res.bytes });
      count += 1;
    } else if (error === "") {
      error = res.error;
    }
  }
  return { shots, error };
};

const photosOf = (
  prefix: string,
  images: readonly { readonly type: string; readonly data: string }[],
) =>
  images.map(({ type, data }, idx) => ({
    key: `${prefix}-ph-${idx}`,
    idx,
    src: `data:${type};base64,${data}`,
  }));

const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;
const HOST_REPORT = /^\[((?:work item|subagent|superagent) [^\]\n]{0,200})\]\s*/;

const eventOf = (
  source: string,
  said: string,
): { label: string; tone: "ready" | "failed" | ""; text: string; url: string } => {
  const item = /^work item (\S+) "(.*)"$/.exec(source);
  const label = item === null ? source : `${item[2]} (${item[1]})`;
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

/** A span as plain time: "42s", "13m 0s", "1h 6m". A turn reads in this, never in raw milliseconds. */
const durationLabel = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/**
 * The neutral sentence a turn's failure takes: the category the run reported, in the product's own voice. The raw
 * provider text stays one tap inside the turn's disclosure, so the footer never shouts a model's error at a reader.
 */
const failureHeadline = (message: string): string => {
  const head = (message.split(": ")[0] ?? message).trim();
  return `This turn failed — ${head.charAt(0).toLowerCase()}${head.slice(1)}`;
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
  const turnDrawn = new Set<number>();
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
    const capsuleInputs: Array<{
      name: string;
      status: (typeof row.executions)[number]["status"];
      args: Record<string, unknown>;
    }> = [];
    // A person's input opens a turn: everything drawn after it belongs to the same footer.
    if (row.turnStart === true) turnId = row.id;
    const tools: Result<"follow">["entries"][number]["tools"] = [];
    for (const execution of row.executions) {
      const { time: _time, paragraphs: outParagraphs, diagnostics: execDiags, ...rest } = execution;
      const args = recordOf(execution.args);
      if (isRelay(execution)) {
        relayStrings.push(execution.name === "work_item_message" ? "worker" : "subagent");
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
      const idx = tools.length;
      const summary = toolTarget(args);
      const reason = firstLine(outParagraphs[0] ?? execDiags[0]?.message ?? "");
      capsuleInputs.push({ name: execution.name, status: execution.status, args });
      tools.push({
        ...rest,
        key: `${row.id}-${idx}-${execution.callId}`,
        idx,
        verb: stepVerb(execution.name, execution.status, summary),
        lines: linesOf(`t-${row.id}-${idx}`, outParagraphs),
        diagnostics: execDiags.map((d, dIdx) => ({ key: `${dIdx}`, ...d })),
        summary,
        reason: execution.status === "failed" ? reason : "",
      });
    }
    turnWork.set(turnId, [...(turnWork.get(turnId) ?? []), ...capsuleInputs]);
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
      photos: photosOf(`m-${row.id}`, row.images),
      voice: row.voice === undefined ? "" : voiceLength(row.voice.seconds),
      author,
      speakerName: row.speaker?.name ?? "",
      speakerPicture: row.speaker?.picture ?? "",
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
        triggers.length === 0,
      turnLabel: "",
      turnFolds: false,
      turnWorkShown: turnDrawn.has(turnId),
      turnFailed: (turn?.failed ?? false) || turnFailure !== undefined,
      turnFailure: turnFailure === undefined ? "" : failureHeadline(turnFailure.message),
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
    });
  }
  // A turn's label is its whole work, and a turn's last readable row can come before its tools: the label settles
  // once every row has been read.
  const folded = new Set(
    messages.filter((message) => message.workOnly).map((message) => message.turnId),
  );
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

/**
 * The workspace's live browser screen, where a person takes over: the Worker serves it under the scope's API, behind
 * the same sign-in as the app (src/browser.ts `browserRoute`), at the address `browser_take_over` gives the bot. It
 * opens on the screen of the chat open in the app, as each bot browses in a window of its own.
 */
    computerUrl: computerUrl(runtime.scope, activeId === 0 ? ROOT_CONVERSATION_ID : activeId),
    computerBase: computerBase(runtime.scope),
