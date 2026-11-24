// The repository session's data: the sessions API (which lists the one session, or none), and its socket read through the shared
// reducer (../src/client/session-state.ts, mounted as ./shared), command outbox, work capsules, and protocol.
import { Lexer, type Token, type Tokens, walkTokens } from "marked";
import { type Child, type ChildEvent, processStatus, spawn } from "@exact/child-process";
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
import { plainText, readMarkdown } from "./shared/said.ts";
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
  type ImageType,
  type PromptImage,
  type ScheduledRun,
  type ScheduledSummary,
  type SearchMatch,
  type SecureFormSummary,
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
              // What waits for the person there, as its session last counted: absent while nothing does.
              pending:
                "pending" in value && typeof value.pending === "number" && value.pending > 0
                  ? value.pending
                  : 0,
            },
          ]
        : [],
    ),
  };
};

/** Resolve the default only when opening a workspace. Explicit chat URLs keep their conversation ids. */
const workspacePrimary = async (token: string, id: string): Promise<Result<"workspacePrimary">> => {
  let conversationId: number = ROOT_CONVERSATION_ID;
  try {
    const response = await fetch(`${origin}${scopeApi(`ws:${id}`)}/primary-bot`, {
      headers: authorized(token),
      redirect: "error",
    });
    const choice = response.ok ? recordOf(await response.text()).conversationId : undefined;
    if (typeof choice === "number" && Number.isSafeInteger(choice) && choice > 0)
      conversationId = choice;
  } catch {
    // Opening Main still gives the person a workspace if the preference could not be read.
  }
  return { id, conversationId };
};

const changePrimaryBot = async (
  token: string,
  scope: string,
  conversationId: number,
): Promise<Result<"changePrimaryBot">> => {
  const fallback = "Could not change the primary bot.";
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/primary-bot`, {
      method: "PUT",
      headers: { ...authorized(token), "content-type": "application/json" },
      body: JSON.stringify({ conversationId }),
      redirect: "error",
    });
    if (response.ok) return { ok: true, error: "" };
    const stated = recordOf(await response.text().catch(() => "")).error;
    return { ok: false, error: typeof stated === "string" ? stated : fallback };
  } catch {
    return { ok: false, error: fallback };
  }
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
  laptops: [],
});

/** The person's machines connected now, as the sheet lists them: the name bots pick, then its OS, shell and home. */
const laptopsOf = (value: unknown): MachineView["laptops"] =>
  Array.isArray(value)
    ? value.flatMap((each) => {
        const machine =
          typeof each === "object" && each !== null ? (each as Record<string, unknown>) : {};
        const name = textOf(machine.name);
        if (name === "") return [];
        const detail = [textOf(machine.os), textOf(machine.shell), textOf(machine.home)]
          .filter((part) => part !== "")
          .join(" · ");
        return [{ name, detail }];
      })
    : [];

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
    laptops: laptopsOf(record.laptops),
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

/** What this Mac's connector is doing, as the sheet says it. */
type LaptopLinkView = Result<"connectLaptop">;

/**
 * The laptop connector as the Mac app runs it (ADR 0003): Node from the person's PATH fetches the workspace's own
 * src/laptop/connector.mjs with the device token and runs it, so the CLI and the app are one connector speaking one
 * protocol. The settings go in on stdin, never in an argument or the environment, and the child keeps the app's own
 * environment: nothing of the workspace's reaches what it runs. A drop restarts it; a refusal (exit 1) or a usage
 * error (exit 2) stops it until the person turns it on again.
 */
const CONNECTOR_BOOT = `
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { url, token, workspace } = JSON.parse(input);
const target = new URL(url);
const loopback = target.hostname === "localhost" || target.hostname.endsWith(".localhost") || target.hostname === "[::1]" || /^127\\.\\d+\\.\\d+\\.\\d+$/.test(target.hostname);
if (target.protocol === "http:" && !loopback) {
  console.error("The device token goes over https only: use the workspace's https:// address.");
  process.exit(2);
}
let source;
try {
  const response = await fetch(new URL("/api/devices/laptop.mjs", url), { headers: { Authorization: "Bearer " + token } });
  if (!response.ok) {
    console.error("The workspace refused the connector: HTTP " + response.status + ".");
    process.exit(response.status === 401 || response.status === 403 ? 1 : 3);
  }
  source = await response.text();
} catch (error) {
  console.error("Could not reach the workspace: " + (error?.cause?.code ?? error?.message ?? error) + ".");
  process.exit(3);
}
const connector = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
await connector.main(workspace ? [url, "--workspace", workspace] : [url], { ...process.env, PI_SUPERAGENT_TOKEN: token });
`;

/** The last thing the running connector said, kept across its events. */
let laptopSaid: { state: string; line: string } = { state: "connecting", line: "" };

const laptopEvent = (
  settings: { url: string; token: string; workspace: string },
  event: ChildEvent,
  child: Child,
): LaptopLinkView => {
  const text = (data: string | ArrayBuffer) =>
    (typeof data === "string" ? data : new TextDecoder().decode(data)).trim();
  switch (event.type) {
    case "spawn":
      child.write(`${JSON.stringify(settings)}\n`);
      child.end();
      laptopSaid = { state: "connecting", line: "" };
      break;
    case "stdout": {
      const said = text(event.data);
      const connected = /Connected to \S+ as ([^\s]+)\./u.exec(said);
      if (connected !== null)
        laptopSaid = { state: "connected", line: `Connected as ${connected[1]}.` };
      else if (said.startsWith("Disconnected")) laptopSaid = { state: "connecting", line: said };
      else if (said.startsWith("The workspace refused"))
        laptopSaid = { state: "stopped", line: said };
      break;
    }
    case "stderr": {
      const said = text(event.data).split("\n").at(-1) ?? "";
      if (said !== "") laptopSaid = { ...laptopSaid, line: said };
      break;
    }
    case "exit":
      laptopSaid =
        event.code === 1 || event.code === 2
          ? { state: "stopped", line: laptopSaid.line || "The connector stopped." }
          : { state: "connecting", line: laptopSaid.line };
      break;
    case "error":
      laptopSaid = {
        state: "failed",
        line: `Could not start Node ${event.message ? `(${event.message})` : ""}: install Node 22 or newer.`,
      };
      break;
    default:
      break;
  }
  return { available: true, ...laptopSaid };
};

/** Starts this Mac's connector while the person keeps it on; elsewhere, says it cannot. */
const connectLaptop = (
  on: boolean,
  token: string,
  scope: string,
): LaptopLinkView | Promise<LaptopLinkView> => {
  if (!processStatus().available) return { available: false, state: "off", line: "" };
  if (!on || token === "") return { available: true, state: "off", line: "" };
  const settings = { url: origin, token, workspace: scope.startsWith("ws:") ? scope.slice(3) : "" };
  return spawn("path:node", ["--input-type=module", "-e", CONNECTOR_BOOT], {
    encoding: "utf8",
    exactRestart: { when: "always", delay: 1000, maxDelay: 30_000, preventExitStatus: [1, 2] },
    exactStream: (event, child) => laptopEvent(settings, event, child),
  });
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
const hooksCall = async (token: string, scope: string, id?: string): Promise<HooksView> => {
  const failed = (error: string): HooksView => ({ ok: false, error, hooks: [] });
  try {
    if (id !== undefined) {
      const deleted = await fetch(
        `${origin}${scopeApi(scope)}/triggers/${encodeURIComponent(id)}`,
        { method: "DELETE", headers: authorized(token), redirect: "error" },
      );
      const body: unknown = await deleted.json().catch(() => undefined);
      if (!deleted.ok && deleted.status !== 404)
        return failed(
          textOf((body as { error?: unknown })?.error) || "The routine was not deleted.",
        );
    }
    const response = await fetch(`${origin}${scopeApi(scope)}/triggers`, {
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
  scope: string,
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
  scope: string,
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
  scope: string,
  chat: number,
): Promise<Result<"openScreen">> => {
  const failed = (error: string): Result<"openScreen"> => ({
    ok: false,
    error,
    recordingAt: 0,
    recordingBot: 0,
  });
  try {
    const shown = await browserPost(token, scope, "show", { chat });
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
  scope: string,
  chat: number,
  what: string,
  description: string,
  startedAt: number,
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
      scope,
      path,
      what === "start" ? { chat } : { chat, description, startedAt },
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

/** The workspace's apps as Connect apps lists them (src/workspace-apps.ts): names and statuses, never a credential. */
type AppsView = Result<"readApps">;

const emptyApps = (scope: string, error: string): AppsView => ({
  scope,
  ok: false,
  error,
  ready: true,
  installed: [],
  catalog: [],
  logins: [],
  signInUrl: "",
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

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const appsOf = (scope: string, body: unknown): AppsView => {
  const record = objectOf(body);
  const slack = objectOf(record.slack);
  return {
    scope,
    ok: true,
    error: "",
    ready: record.ready !== false,
    installed: recordsOf(record.apps).map((each) => ({
      id: textOf(each.id),
      name: textOf(each.name),
      title: textOf(each.title),
      catalog: textOf(each.catalog),
      type: textOf(each.type),
      line: textOf(each.line),
      site: textOf(each.site),
      status: textOf(each.status),
      signIn: textOf(each.signIn),
      many: each.many === true,
      tokenHint: textOf(each.tokenHint),
      url: textOf(each.url),
      command: textOf(each.command),
      accounts: recordsOf(each.accounts).map((account) => ({
        id: textOf(account.id),
        label: textOf(account.label),
        who: textOf(account.who),
        status: textOf(account.status),
      })),
      tools: recordsOf(each.tools).map((tool) => ({
        name: textOf(tool.name),
        description: textOf(tool.description),
        on: tool.on !== false,
      })),
    })),
    catalog: recordsOf(record.catalog).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.title),
      line: textOf(each.line),
      category: textOf(each.category),
      featured: each.featured === true,
      many: each.many === true,
      signIn: textOf(each.signIn),
      added: textOf(each.added),
    })),
    logins: recordsOf(record.logins).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.site),
      detail: `${textOf(each.username)}${each.totp === true ? " · one-time code" : ""}`,
    })),
    signInUrl: textOf(objectOf(record.signIn).url),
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

type AppsBody = Record<
  string,
  string | number | boolean | undefined | readonly string[] | readonly Record<string, string>[]
>;

/** One call of the apps API, answered with the sheet's new state or the Worker's refusal in its own words. */
const appsCall = async (
  token: string,
  scope: string,
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: AppsBody },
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
      const error = textOf(objectOf(body).error);
      return emptyApps(scope, error || "The Worker refused that.");
    }
    return appsOf(scope, body);
  } catch {
    return emptyApps(scope, "Could not reach the session.");
  }
};

const blankless = (value: string): string | undefined => (value.trim() === "" ? undefined : value);

/**
 * A sign-in opens the provider's page in a new tab. The tab opens while the press is still the browser's user
 * activation, before the Worker answers, and goes to the provider's page once it does; a host that opens no tab (or a
 * blocker) leaves the sheet's **Reopen** link.
 */
const signInTab = (): { go(url: string): void; close(): void } => {
  type Tab = { location: { href: string }; opener: unknown; close(): void };
  const open = (globalThis as { open?: (url: string, target: string) => Tab | null }).open;
  const tab = typeof open === "function" ? open.call(globalThis, "about:blank", "_blank") : null;
  if (tab !== null) tab.opener = null;
  return {
    go: (url) => {
      if (tab !== null) tab.location.href = url;
    },
    close: () => tab?.close(),
  };
};

const signIn = async (
  token: string,
  scope: string,
  app: string,
  account: string,
  label: string,
): Promise<AppsView> => {
  const tab = signInTab();
  const answer = await appsCall(token, scope, `/${encodeURIComponent(app)}/accounts`, {
    method: "POST",
    body: { account: blankless(account), label: blankless(label) },
  });
  if (answer.ok && answer.signInUrl !== "") tab.go(answer.signInUrl);
  else tab.close();
  return answer;
};

/**
 * A change the sheet asks for: `what` names it, `first` the app (or a catalog entry, a login's site, a Slack bot) and
 * `second` an account; `secret` carries a token, a password or Slack's signing secret, and `extra` a label, a
 * one-time code seed or the tools left off, one per line.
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
  const app = `/${encodeURIComponent(first)}`;
  switch (what) {
    case "install":
      return appsCall(token, scope, `/catalog/${encodeURIComponent(first)}`, {
        method: "POST",
      });
    case "sign-in":
      return signIn(token, scope, first, second, extra);
    case "save-token":
      return appsCall(token, scope, `${app}/accounts`, {
        method: "POST",
        body: { token: secret, account: blankless(second), label: blankless(extra) },
      });
    case "remove-account":
      return appsCall(token, scope, `${app}/accounts/${encodeURIComponent(second)}`, {
        method: "DELETE",
      });
    case "remove-app":
      return appsCall(token, scope, app, { method: "DELETE" });
    case "refresh-app":
      return appsCall(token, scope, `${app}/refresh`, { method: "POST" });
    case "set-tools":
      return appsCall(token, scope, `${app}/tools`, {
        method: "POST",
        body: { off: extra.split("\n").filter((name) => name !== "") },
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
    case "remove-login":
      return appsCall(token, scope, `/logins/${encodeURIComponent(first)}`, {
        method: "DELETE",
      });
    default:
      return Promise.resolve(emptyApps(scope, `Nothing to do as ${what}.`));
  }
};

/** Splits a command's arguments as a shell would for plain words and quoted strings. */
const argumentsOf = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? "",
  );

/** **Add a custom connector**: a Remote HTTPS server (with one optional header and OAuth client) or a command. */
const addCustom = (
  token: string,
  scope: string,
  name: string,
  type: string,
  url: string,
  headerName: string,
  headerValue: string,
  clientId: string,
  clientSecret: string,
  command: string,
  args: string,
): Promise<AppsView> =>
  appsCall(token, scope, "/custom", {
    method: "POST",
    body:
      type === "command"
        ? { name: name.trim(), type, command: command.trim(), arguments: argumentsOf(args) }
        : {
            name: name.trim(),
            type: "remote",
            url: url.trim(),
            headers:
              headerName.trim() === "" ? [] : [{ name: headerName.trim(), value: headerValue }],
            clientId: blankless(clientId),
            clientSecret: blankless(clientSecret),
          },
  });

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

/** The browser can show these sources directly, with ordinary links as the fallback for other destinations. */
function mediaSource(href: string): { url: URL; relative: boolean; sameSite: boolean } | undefined {
  try {
    const relative = /^\/(?![\/\\])/u.test(href);
    if (!relative && !/^https?:\/\//iu.test(href)) return undefined;
    const url = new URL(href, "https://local.invalid");
    const fixture = url.origin === origin && url.hostname === "127.0.0.1";
    if ((!fixture && url.protocol !== "https:") || url.username || url.password) return undefined;
    if (relative && (url.origin !== "https://local.invalid" || url.pathname.startsWith("//")))
      return undefined;
    return { url, relative, sameSite: relative || fixture };
  } catch {
    return undefined;
  }
}

/** Find label boundaries in the original Markdown, including escapes and code spans. */
function rawLinkLabel(raw: string): { start: number; end: number } | undefined {
  const opening = raw.startsWith("![") ? 1 : raw.startsWith("[") ? 0 : -1;
  if (opening < 0) return undefined;
  let nesting = 1;
  const syntax = /\\.|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|[\[\]]/gu;
  for (const part of raw.slice(opening + 1).matchAll(syntax)) {
    if (part[0] === "[") nesting++;
    if (part[0] === "]" && --nesting === 0) {
      return { start: opening + 1, end: opening + part.index + 1 };
    }
  }
  return undefined;
}

/** Keep the label's escapes and code spans while passing the lexer’s destination to Exact. */
function linkMarkdown(
  { raw, href }: Tokens.Link | Tokens.Image,
  citation: (raw: string) => string | undefined,
): string {
  const marker = citation(raw);
  if (marker !== undefined) return marker;
  const label = rawLinkLabel(raw);
  if (!label) return raw;
  return `${raw.slice(0, label.end + 1)}(<${href.replace(/[<>\s\\]/gu, encodeURIComponent)}>)`;
}

/** Resolve links from parsed tokens and keep code, escaped text and raw HTML as source. */
function resolveReplyLinks(
  source: string,
  tokens: Token[],
  citation: (raw: string) => string | undefined,
): string {
  let cursor = 0;
  let result = "";
  const write = (parts: Token[]) => {
    for (const token of parts) {
      const guarded = ["link", "image", "code", "codespan", "escape", "html"].includes(token.type);
      if (!guarded) {
        if (token.type === "list") {
          for (const item of (token as Tokens.List).items) write(item.tokens);
        } else if ("tokens" in token && Array.isArray(token.tokens)) {
          write(token.tokens);
        }
        continue;
      }
      const start = source.indexOf(token.raw, cursor);
      if (start < 0) continue;
      result += source.slice(cursor, start);
      cursor = start + token.raw.length;
      result +=
        token.type === "link" || token.type === "image"
          ? linkMarkdown(token as Tokens.Link | Tokens.Image, citation)
          : token.raw;
    }
  };
  write(tokens);
  return result + source.slice(cursor);
}

/** Preserve a paragraph fragment through Exact’s block scanner without rewriting literal code. */
function paragraphFragment(text: string): string {
  const source = text.trimStart();
  type Span = { start: number; end: number };
  const codeSpans: Span[] = [];
  const links: Span[] = [];
  const locateInline = (tokens: Token[], input: string, offset: number) => {
    let cursor = 0;
    for (const token of tokens) {
      const start = input.indexOf(token.raw, cursor);
      if (start < 0) continue;
      cursor = start + token.raw.length;
      const span = { start: offset + start, end: offset + cursor };
      if (token.type === "codespan") codeSpans.push(span);
      if (token.type === "link" || token.type === "image") {
        if (token.type === "link") links.push(span);
        const label = rawLinkLabel(token.raw);
        if (label) {
          // Marked unescapes brackets before lexing link children, so their offsets
          // may not match the raw label. Lex the source label for literal code spans.
          const raw = token.raw.slice(label.start, label.end);
          const lexer = new Lexer();
          lexer.state.inLink = true;
          locateInline(lexer.inlineTokens(raw), raw, span.start + label.start);
        }
      } else if ("tokens" in token && Array.isArray(token.tokens)) {
        locateInline(token.tokens, token.raw, span.start);
      }
    }
  };
  locateInline(Lexer.lexInline(source), source, 0);
  const contains = (spans: Span[], position: number) =>
    spans.some(({ start, end }) => start <= position && position < end);

  return source.replace(
    /\n|^([ \t]{0,3})([>#]|[+*-](?=[ \t]|$)|(\d{1,9})([.)])(?=[ \t]|$))/gmu,
    (
      match,
      indent: string | undefined,
      marker: string | undefined,
      number: string | undefined,
      punctuation: string | undefined,
      start: number,
    ) => {
      const position = start + (indent?.length ?? 0);
      if (contains(codeSpans, position)) return match;
      if (contains(links, position)) return match === "\n" ? " " : match;
      if (indent === undefined) return match;
      return punctuation ? indent + number + "\\" + punctuation : indent + "\\" + marker;
    },
  );
}

function replyBlocks(
  source: string,
  paragraphs: readonly string[],
): Result<"follow">["liveBlocks"] {
  const blocks: Result<"follow">["liveBlocks"] = [];
  const add = (kind: string, text: string, url = "", rows: string[][] = [], detail = "") => {
    blocks.push({
      idx: blocks.length,
      kind,
      text,
      url,
      detail,
      rows: rows.map((cells, idx) => ({
        idx,
        cells: cells.map((text, column) => ({ column, text })),
      })),
    });
  };
  // Read the full turn so a blank line inside a fenced block stays part of its code.
  const markdown = readMarkdown(source);
  const hasDefinitions = Object.keys(markdown.links).length > 0;
  const footnotes = new Map<string, string>();
  for (const { type, raw } of markdown) {
    const prefix = type === "def" ? /^ {0,3}(\[\^[^\]\s]+\]):[ \t]*/u.exec(raw) : null;
    const marker = prefix?.[1];
    if (prefix && marker !== undefined && !footnotes.has(marker)) {
      footnotes.set(marker, raw.slice(prefix[0].length).trim());
    }
  }
  const cited = new Map<string, number>();
  const citation = (raw: string): string | undefined => {
    if (!footnotes.has(raw)) return undefined;
    const number = cited.get(raw) ?? cited.size + 1;
    cited.set(raw, number);
    return `[${number}]`;
  };
  let rich = false;
  const prose = (raw: string, tokens: Token[]): string => {
    const source = raw.trimEnd();
    const text = hasDefinitions ? resolveReplyLinks(source, tokens, citation) : source;
    if (text !== source) rich = true;
    return text;
  };
  const addMedia = (media: Tokens.Image | Tokens.Link): boolean => {
    const src = footnotes.has(media.raw) ? undefined : mediaSource(media.href);
    if (!src) return false;
    const { url, relative, sameSite } = src;
    const path = url.pathname.toLowerCase();
    const extension = /\.([a-z0-9]+)$/u.exec(path)?.[1] ?? "";
    let kind = "link";
    if (
      media.type === "image" ||
      (sameSite && /^(avif|gif|jpe?g|png|webp|svg|bmp|ico)$/u.test(extension))
    ) {
      kind = sameSite ? "image" : "external-image";
    } else if (/^(mp4|webm|mov|m4v)$/u.test(extension)) {
      kind = "video";
    } else if (/^(mp3|m4a|aac|wav|ogg|opus|flac)$/u.test(extension)) {
      kind = "audio";
    } else if (/^(pdf|csv|tsv|docx?|xlsx?|pptx?|zip|json|txt|md)$/u.test(extension)) {
      kind = "file";
    }
    const href = relative ? `${url.pathname}${url.search}${url.hash}` : url.href;
    const title =
      media.text !== "" && media.text !== media.href
        ? media.text
        : kind === "link"
          ? sameSite
            ? url.pathname
            : url.hostname
          : (url.pathname.split("/").at(-1) ?? "");
    const detail =
      kind === "file"
        ? [extension.toUpperCase(), sameSite ? "" : url.hostname].filter(Boolean).join(" · ")
        : sameSite
          ? ""
          : url.hostname;
    add(kind, title, href, [], detail);
    rich = true;
    return true;
  };
  for (const token of markdown) {
    if (token.type === "space" || token.type === "def") continue;
    if (token.type === "table") {
      const { header, rows } = token as Tokens.Table;
      const cells = (row: Tokens.TableCell[]) => row.map((cell) => prose(cell.text, cell.tokens));
      add("table", "", "", [cells(header), ...rows.map(cells)]);
      rich = true;
    } else if (token.type === "code") {
      const code = token as Tokens.Code;
      add("code", code.text, "", [], code.lang?.trim().split(/\s+/u, 1)[0]?.slice(0, 32) ?? "");
      rich = true;
    } else {
      const part =
        token.type === "paragraph" && token.tokens?.length === 1 ? token.tokens[0] : undefined;
      const media =
        part?.type === "image" || part?.type === "link"
          ? (part as Tokens.Image | Tokens.Link)
          : undefined;
      if (media && addMedia(media)) continue;
      if (token.type === "paragraph" && token.tokens?.some((part) => part.type === "image")) {
        let pending: Token[] = [];
        let split = false;
        const flush = () => {
          const raw = pending
            .map((part) => part.raw)
            .join("")
            .trimEnd();
          if (raw.trim()) add("prose", paragraphFragment(prose(raw, pending)));
          pending = [];
        };
        for (const part of token.tokens) {
          if (part.type === "image" && mediaSource((part as Tokens.Image).href)) {
            flush();
            addMedia(part as Tokens.Image);
            split = true;
          } else {
            pending.push(part);
          }
        }
        if (split) {
          flush();
          continue;
        }
      }
      add("prose", prose(token.raw, [token]));
      if (token.type === "list") {
        // Preserve list numbering and indentation, with the images just beneath the list.
        walkTokens([token], (part) => {
          if (part.type === "image") addMedia(part as Tokens.Image);
        });
      }
    }
  }
  if (rich) {
    if (cited.size > 0) {
      add(
        "prose",
        [...cited].map(([marker, number]) => `${number}. ${footnotes.get(marker)}`).join("\n"),
      );
    }
    return blocks;
  }
  // Ordinary replies keep their paragraph boundaries, selection indices and normal Markdown formatting.
  blocks.length = 0;
  for (const paragraph of paragraphs) add("prose", paragraph);
  return blocks;
}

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
 * Why a turn failed, after the footer's one red word "Failed": the category the run reported, in the product's own
 * voice ("the model request failed"). The raw provider text stays one tap inside the turn's disclosure, so the
 * footer never shouts a model's error at a reader.
 */
const failureHeadline = (message: string): string => {
  const head = (message.split(": ")[0] ?? message).trim();
  return `${head.charAt(0).toLowerCase()}${head.slice(1)}`;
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
    // A person's answer to an approval card: a quiet stamp of Allowed or Denied, and what was decided.
    if (row.decided !== undefined) {
      role = "decided";
      label = row.decided.decision === "denied" ? "Denied" : "Allowed";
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

/**
 * The workspace's live browser screen, where a person takes over: the Worker serves it under the scope's API, behind
 * the same sign-in as the app (src/browser.ts `browserRoute`), at the address `browser_take_over` gives the bot. It
 * opens on the screen of the chat open in the app, as each bot browses in a window of its own.
 */
const computerUrl = (scope: string, chat: number): string => `${computerBase(scope)}?chat=${chat}`;

/** The workspace's browser on the Worker: its take-over page, and beside it the screen, its stills and Teach a task. */
const computerBase = (scope: string): string => `${origin}${scopeApi(scope)}/computer/`;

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
      title: MAIN_BOT_NAME,
      phrase,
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
      title,
      phrase,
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
      title,
      phrase,
      searchText: `${title} ${phrase}`.toLowerCase(),
      manageable: false,
      pinned: false,
      archived: false,
      picture: "",
      group: false,
      label: "",
    });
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
    card.kind === "message" || card.kind === "question"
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

/** An amount of US dollars as a person reads it: `$12.40`. */
const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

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
  connectLaptop: ([on, token, scope]) => connectLaptop(on, token, scope),
  listSessions: ([token, scope]) => listSessions(token, scope),
  listWorkspaces: ([token]) => listWorkspaces(token),
  createWorkspace: ([token]) => createWorkspace(token),
  workspacePrimary: ([token, id]) => workspacePrimary(token, id),
  changePrimaryBot: ([token, scope, conversationId]) =>
    changePrimaryBot(token, scope, conversationId),
  deleteWorkspace: ([token, scope]) => deleteWorkspace(token, scope),
  loadIdentity: ([token, scope, stored]) => loadIdentity(token, scope, stored),
  readConfig: ([token, scope]) => readConfig(token, scope),
  saveConfig: ([token, scope, text]) => writeConfig(token, scope, "PUT", text),
  clearConfig: ([token, scope]) => writeConfig(token, scope, "DELETE", ""),
  saveSpend: ([token, scope, text]) => {
    const usd = dollarsOf(text);
    return usd === undefined
      ? { ok: false, error: "Enter the pool in US dollars, such as 50." }
      : writeSpend(token, scope, usd);
  },
  clearSpend: ([token, scope]) => writeSpend(token, scope, undefined),
  readMachine: ([token, scope]) => readMachine(token, scope),
  readHooks: ([token, scope]) => hooksCall(token, scope),
  deleteHook: ([token, scope, id]) => hooksCall(token, scope, id),
  readStill: ([token, scope, chat]) => readStill(token, scope, chat),
  openScreen: ([token, scope, chat]) => openScreen(token, scope, chat),
  teach: ([token, scope, chat, what, description, startedAt]) =>
    teachTask(token, scope, chat, what, description, startedAt),
  controlMachine: ([token, scope, action]) => controlMachine(token, scope, action),
  readApps: ([token, scope]) => appsCall(token, scope, "", { method: "GET" }),
  changeApps: ([token, scope, what, first, second, secret, extra]) =>
    changeApps(token, scope, what, first, second, secret, extra),
  addCustom: ([
    token,
    scope,
    name,
    type,
    url,
    headerName,
    headerValue,
    clientId,
    clientSecret,
    command,
    args,
  ]) =>
    addCustom(
      token,
      scope,
      name,
      type,
      url,
      headerName,
      headerValue,
      clientId,
      clientSecret,
      command,
      args,
    ),
  answerForm: ([token, scope, id, kind, first, second, third]) =>
    answerForm(token, scope, id, kind, first, second, third),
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
  normalizeName: ([name]) => ({ name: normalizeUsername(name) }),
  follow: ([id, token, username, attempt, deepLink]) =>
    follow(id, token, username, attempt, deepLink),
  prepareShot: preparePicked,
  prepareFiles,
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
   * The images a restored draft names, read back from where they wait. One the store no longer holds is left out, so a
   * draft whose file was swept restores as the words it kept.
   */
  readDraftImages: async ([images], _store, storage) => {
    const shots = [];
    for (const image of images) {
      try {
        await storage.fs.stat(image.path);
        shots.push(image);
      } catch {
        // A file that is gone takes no message with it: the draft still restores without it.
      }
    }
    return { shots };
  },
  /** Frees the bytes of images a draft or a sent message no longer needs; one already gone is nothing to do. */
  forgetShots: async ([paths], _store, storage) => {
    for (const path of paths) await storage.fs.rm(path).catch(() => undefined);
    return { ok: true, error: "" };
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
  createToken: () => createToken(),
  readDevices: ([token]) => devicesCall(token, "", "GET", "Could not read your devices."),
  revokeDevice: ([token, id]) =>
    devicesCall(token, `/${encodeURIComponent(id)}`, "DELETE", "The device was not revoked."),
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
