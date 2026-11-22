import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import type { CodemodeSandboxDurableObject } from "@earendil-works/pi-codemode/cloudflare";
import {
  AgentDoc,
  configure,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  type EntryRecord,
  type Page,
  type Storage,
  type EntryId,
  Harness,
  type TaskGraph,
  type TaskId,
  type Tx,
  type Wake,
  type WatchHandle,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  DEVICE_HEADER,
  DEVICE_ISSUED_HEADER,
  DRAFT_PRINCIPAL_HEADER,
  IDENTITY_HEADER,
} from "./auth.ts";
import { DEVICE_SIGNED_OUT, deviceDirectory, deviceTag } from "./devices.ts";
import { normalizeUsername } from "./identity.ts";
import { type Agent, createAgent, DEFAULT_MAX_SUBAGENTS, modelRef } from "./chat.ts";
import { FAUX_PROVIDER, fauxModels } from "./faux-model.ts";
import type { SpendState, SpendUsage } from "./model-spend.ts";
import {
  deliverEmail,
  type EmailSender,
  type InboundEmail,
  triggerEmailAddress,
  WorkspaceEmail,
} from "./email.ts";
import {
  admitVoiceNote,
  type RecordedNote,
  type VoiceNoteResult,
  whisperTranscriber,
} from "./voice.ts";
import {
  type ComputerAction,
  ComputerControls,
  type ComputerOutcome,
  type ComputerView,
  type RestoreOutcome,
  computerId,
} from "./computer.ts";
import { SandboxAssignment, stopRunningSubagents, Subagents } from "./subagents.ts";
import {
  applyChatChange,
  chatName,
  createChat,
  isChat,
  PersonChat,
  PERSON_CHAT_KIND,
  type PersonChatValue,
  pictureOf,
  PrimaryBot,
  releasePrimaryBot,
} from "./person-chat.ts";
import type { BotAgent } from "./templates.ts";
import { forgetSharedNotesOf } from "./memory.ts";
import { readGroup, sayInGroup } from "./group.ts";
import { listBots } from "./handoff.ts";
import { clearDraft, readDraft, writeDraft } from "./drafts.ts";
import { githubClient, type GitHubPort } from "./github/client.ts";
import {
  REPO_SESSION_ID,
  REPO_SESSION_PREFIX,
  repoSessionName,
  type WorkspaceId,
  RETIRED_INSTANCE_PREFIX,
  retiredInstanceFromSessionName,
  workspaceFromSessionName,
} from "./workspaces.ts";
import {
  parseSettings,
  readSettings,
  SETTINGS_KEYS,
  type SettingsDocument,
  settingsKeysOf,
} from "./settings.ts";
import { admitPrompt } from "./prompt-identity.ts";
import { forkFromApp, MadeForks } from "./fork.ts";
import { retiredWork, retireWorkItems } from "./retired-work.ts";
import {
  countLinuxAssignments,
  eraseLinuxSandboxes,
  LINUX_RETIRED,
  type LinuxErasure,
  type LinuxSandboxCount,
} from "./linux-erasure.ts";
import {
  deleteTemplatesFrom,
  instanceDirectory,
  sessionIndex,
  templateStore,
  workspaceDirectory,
} from "./session-index.ts";
import type { LinuxSandbox } from "./sandbox/linux.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import { BROWSER_PATH, browserPort } from "./browser.ts";
import { NIMBUS_CONFIG, nimbusSandboxes } from "./sandbox/nimbus.ts";
import type { SandboxKind, SandboxProvider } from "./sandbox/port.ts";
import { Nimbus } from "@nimbus-sh/sdk/sandbox";
import {
  type BotPicture,
  type ChatManageAction,
  InvalidClientCommand,
  inSession,
  MAX_CLIENT_FRAME_CHARACTERS,
  type ActivityGraph,
  parseClientCommand,
  PERSON_INPUT_KIND,
  promptContent,
  userInputText,
  type ClientCommand,
  type ConversationSummary,
  type ScheduledRun,
  type LibraryAction,
  type LibraryItemSummary,
  REPOSITORY_RESET_CLOSE,
  type ServerEvent,
  TASK_KIND,
} from "./protocol.ts";
import {
  admitPageMessage,
  embeddedPage,
  Library,
  LIBRARY_KIND,
  type LibraryItem,
  type LibraryKind,
  newShareToken,
  type PageStore,
  resolveCapability,
  signGrant,
  snapshotPath,
  WORKSPACE_PAGE_PREFIX,
} from "./pages.ts";
import { sqlitePageStore } from "./pages-store.ts";
import {
  cancelInstruction,
  DeliverScheduledInstruction,
  liveDeliveries,
  PausedSchedules,
  pausedInstructions,
  pauseInstruction,
  resumeInstruction,
  routineOf,
  RoutineRuns,
  type ScheduledInstruction,
  ScheduledList,
  stopDelivery,
  testInstruction,
} from "./schedule.ts";
import {
  attributesFrom,
  createTrigger,
  deleteTrigger,
  deliverWebhook,
  type EventOutcome,
  listTriggers,
  type MadeTrigger,
  type TriggerEvent,
  TriggerRefusal,
  type TriggerSummary,
  triggerConversation,
  triggerExpired,
  triggerPath,
} from "./triggers.ts";
import { searchConversations } from "./search.ts";
import {
  isSlackThread,
  receiveSlackEvent,
  SLACK_EVENTS_HOOK,
  type SlackEventOutcome,
  type SlackRequest,
} from "./slack.ts";
import { OutsideReach } from "./reach.ts";
import { secretBox } from "./secrets.ts";
import { admitDemonstration, type DemonstrationInput, type DemonstrationResult } from "./teach.ts";
import { egressAnswer, type EgressAnswer, readSigners } from "./connectors.ts";
import { migrateApps, readApps, serversOf } from "./apps.ts";
import { CATALOG } from "./catalog.ts";
import {
  type Callback,
  type CallbackOutcome,
  openSignIn,
  type WorkspaceSelector,
} from "./oauth.ts";
import { restoreComputer } from "./computer-restore.ts";
import { formSummary, type SecureForm, Vault, VAULT_KIND } from "./vault.ts";
import {
  type AppsAnswer,
  type AppsHost,
  appsOperation,
  type AppsRequest,
  completeSignIn,
  oauthHostOf,
  syncMcp,
} from "./workspace-apps.ts";
import type { SessionTitlePort } from "./session-title.ts";
import { ActivityTagger, harnessActivityReader } from "./activity.ts";
import {
  ApprovalRules,
  changeRules,
  decideApproval,
  dismissApprovals,
  loosensRules,
  rulesSummary,
  selectApprovals,
} from "./approvals.ts";
import { KeyedSerialQueue } from "./serial.ts";
import { entrySaid, lastSaidBack } from "./said.ts";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

/** When the older device token a socket was opened with was issued, as the Worker verified it; absent for any other. */
const deviceIssuedAt = (request: Request): number | undefined => {
  const value = Number(request.headers.get(DEVICE_ISSUED_HEADER) ?? "");
  return request.headers.has(DEVICE_ISSUED_HEADER) && Number.isFinite(value) ? value : undefined;
};

const reportError = (
  message: string,
  error: unknown,
  details: Readonly<Record<string, unknown>> = {},
): void => {
  console.error(
    JSON.stringify({
      message,
      ...details,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
};

/** While work can run, the alarm stays this far ahead, so an evicted instance is woken to resume it. */
const HEARTBEAT_MS = 60_000;
/** The cards waiting for the person in an activity graph: the parked calls the app's Needs you lists. */
const waitingCards = (graph: ActivityGraph): number =>
  Object.values(graph.tasks).filter((task) => task.approval !== undefined).length;
const CONVERSATION_PAGE_SIZE = 100;
/**
 * How a row's last line is found: the newest entries a page at a time, and no further back than this many, since a
 * bot's words are seldom more than one turn of work behind its last entry.
 */
const SAID_PAGE_SIZE = 20;
const SAID_SCAN_LIMIT = 200;
const CONVERSATION_DELETIONS = "pending-conversation-deletions";

/** Chats from older builds have neither ownership nor the durable marker for a person's chat. */
async function legacyConversations(storage: Storage): Promise<ConversationId[]> {
  const result: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanConversations(
      {},
      CONVERSATION_PAGE_SIZE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    for (const record of page.items) {
      if (inSession(record)) continue;
      const markers = await storage.scanDocuments(
        {
          scope: { kind: "conversation", conversationId: record.id },
          kind: PERSON_CHAT_KIND,
          at: "current",
        },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      if (markers.items.length === 0) result.push(record.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return result;
}

/**
 * One conversation waiting to be removed while the session can restart without interrupting work. A deletion a person
 * asked for in the app (`fromApp`) takes the conversations its chat owns — the subagents it started — with it, and is
 * not announced in the main chat, because the person who asked watched it happen; one the agent's own tool queued
 * keeps anything another conversation needs and reports its result. An id alone is how an earlier version stored one.
 */
type PendingDeletion = number | { readonly id: number; readonly fromApp: true };
/**
 * The workspace's settings, as a person set them. The key is the one a repository's config override was kept under:
 * an override stored before settings moved to the workspace holds them already, and its other keys are not read.
 */
const SETTINGS = "config-override";
/** What the session has spent on models today, and the condition a person was told about, kept across restarts. */
const SPEND_STATE = "model-spend";
/** The origin people reach this session at, as the last request through the Worker named it: a trigger's URL uses it. */
const PUBLIC_ORIGIN = "public-origin";
/** The workspace's weekly pool of model spend, as a person set it. */
const SPEND_POOL = "spend-pool";
/** Set when a bot used the workspace's computer since the supervisor last read its disk, which clears it. */
const COMPUTER_USED = "computer-used";

/** What the main conversation hears when a person recovered or reset the computer: its bots learn why work stopped. */
const computerLine = (
  action: ComputerAction,
  by: string,
  outcome: { readonly ended?: number } & RestoreOutcome,
): string => {
  const { ended, unrestored = [], serversDown = [] } = outcome;
  if (action === "recover")
    return `The computer was recovered by ${by}: ${ended === 1 ? "1 command, shell or server" : `${ended ?? 0} commands, shells and servers`} running on it ended, and its files stayed.`;
  const skills =
    unrestored.length === 0
      ? "its saved skills were written back"
      : `these saved skills could not be written back and need saving again: ${unrestored.join(", ")}`;
  const servers =
    serversDown.length === 0
      ? ""
      : ` These MCP servers added by command did not answer once started again, and need fixing or adding again: ${serversDown.join(", ")}.`;
  return `The computer was reset by ${by}: it was erased, files and installed tools included, and ${skills}.${servers}`;
};

/**
 * A deleted workspace's record of what it still holds outside itself that only its own storage names: the sandboxes
 * its subagents ran in, and the templates its bots shared before the template store recorded where each came from.
 * Once it is written the session opens nothing again; it goes last, with the rest of the storage (`eraseWorkspace`).
 */
const ERASURE = "workspace-erasure";
/** Set once the session's pass found no Linux sandbox left to destroy (src/linux-erasure.ts): later opens skip it. */
const LINUX_SANDBOXES_ERASED = "linux-sandboxes-erased";
/** What a deleted workspace answers, and the reason its sockets close with. */
const ERASED = "This workspace was deleted";
type Erasure = {
  readonly resetId?: string;
  readonly sandboxes: readonly { readonly id: string; readonly kind: SandboxKind }[];
  readonly templates: readonly string[];
};

/** The weekly pool a person set, kept in the workspace rather than in a repository. */
type SpendPool = { readonly usd: number; readonly by: string; readonly at: number };

/** The most a weekly pool may be, so a typo of a few digits is refused rather than lifting every limit. */
const MAX_WEEKLY_POOL_USD = 100_000;

/** What a socket carries through hibernation: who it is and, once it watches one, its conversation. */
type SessionConnectionState = {
  readonly username: string;
  /** Who the Worker verified for this connection; absent when it verified nobody. */
  readonly identity?: string;
  readonly draftPrincipal?: string;
  /** The conversation the socket watches, and whether its person is typing there. */
  readonly watching?: { readonly conversationId: number; readonly typing: boolean };
};

type LegacyPartyServerAttachment = {
  readonly __user?: unknown;
};

type WSMessage = string | ArrayBuffer;

const isConversationId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * The connection state an attachment holds, or null. An attachment written before `watching` existed keeps the
 * conversation and typing flag at its top level, and typing counts only with a conversation.
 */
const parseConnectionState = (value: unknown): SessionConnectionState | null => {
  if (typeof value !== "object" || value === null) return null;
  const state = value as Record<string, unknown>;
  if (typeof state.username !== "string") return null;
  if (state.identity !== undefined && typeof state.identity !== "string") return null;
  if (state.draftPrincipal !== undefined && typeof state.draftPrincipal !== "string") return null;
  const base = {
    username: state.username,
    ...(state.identity === undefined ? {} : { identity: state.identity }),
    ...(state.draftPrincipal === undefined ? {} : { draftPrincipal: state.draftPrincipal }),
  };
  const watching = state.watching;
  if (watching !== undefined) {
    if (typeof watching !== "object" || watching === null) return null;
    const { conversationId, typing } = watching as Record<string, unknown>;
    if (!isConversationId(conversationId) || typeof typing !== "boolean") return null;
    return { ...base, watching: { conversationId, typing } };
  }
  if (state.conversationId === undefined) return base;
  if (!isConversationId(state.conversationId)) return null;
  return {
    ...base,
    watching: { conversationId: state.conversationId, typing: state.typing === true },
  };
};

const connectionState = (socket: WebSocket): SessionConnectionState | null => {
  const attachment: unknown = socket.deserializeAttachment();
  const state = parseConnectionState(attachment);
  if (state !== null) return state;
  // Hibernated sockets can survive a deployment from the former PartyServer implementation.
  if (typeof attachment !== "object" || attachment === null || !("__user" in attachment)) {
    return null;
  }
  return parseConnectionState((attachment as LegacyPartyServerAttachment).__user);
};

const setConnectionState = (socket: WebSocket, state: SessionConnectionState): void => {
  socket.serializeAttachment(state);
};

const usernameForConnection = (connectionId: string, request: Request): string => {
  const requested = new URL(request.url).searchParams.get("username") ?? "";
  const username = normalizeUsername(requested);
  if (username.length > 0) return username;
  const suffix = connectionId.replace(/[^a-z0-9]/giu, "").slice(0, 6) || "guest";
  return `Guest-${suffix}`;
};

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

const reciprocateClose = (socket: WebSocket, code: number, reason: string): void => {
  if (isReservedCloseCode(code)) return;
  try {
    socket.close(code, reason);
  } catch {
    // The socket is already closed or the peer is no longer reachable.
  }
};

const attributedPrompt = (username: string, content: string): string => `[${username}]\n${content}`;

/** The one line a person's change of a workspace's settings writes. */
const settingsSetLine = (by: string, keys: readonly string[]): string =>
  `Workspace settings set by ${by}: ${keys.join(", ")}.`;

const settingsClearedLine = (by: string): string =>
  `Workspace settings cleared by ${by}: no spend ceiling and no mute.`;

type RowAttributes = {
  readonly title?: string;
  readonly archived?: true;
  readonly pinnedAt?: number;
  readonly picture?: BotPicture;
  readonly label?: string;
  readonly members?: readonly number[];
};

/**
 * What a chat's own document adds to its row: the name and picture it shows and the two attributes of the list. A group
 * chat shows its members where a bot shows its picture.
 */
const chatSummary = (chat: PersonChatValue, id: ConversationId): RowAttributes => ({
  title: chatName(chat),
  ...(chat.members === undefined ? { picture: pictureOf(chat, id) } : { members: chat.members }),
  ...(chat.label === undefined ? {} : { label: chat.label }),
  ...(chat.archived === true ? { archived: true as const } : {}),
  ...(chat.pinnedAt === undefined ? {} : { pinnedAt: chat.pinnedAt }),
});

/** One row of the session's list: what the record says, and what the conversation's own document adds to it. */
const conversationSummary = (
  conversation: ConversationRecord,
  row: RowAttributes = {},
): ConversationSummary => ({
  id: conversation.id,
  ...(conversation.owner === undefined
    ? {}
    : { owner: { conversationId: conversation.owner.conversationId } }),
  ...(row.title === undefined || row.title === "" ? {} : { title: row.title }),
  ...(row.archived === true ? { archived: true as const } : {}),
  ...(row.pinnedAt === undefined ? {} : { pinnedAt: row.pinnedAt }),
  ...(row.picture === undefined ? {} : { picture: row.picture }),
  ...(row.label === undefined ? {} : { label: row.label }),
  ...(row.members === undefined ? {} : { members: row.members }),
});

/**
 * `wrangler types` cannot see the implementations of classes exported by the separate sandbox Worker.
 */
type SessionEnv = Omit<Env, "LINUX_SANDBOX" | "CODEMODE_SANDBOX" | "BROWSER" | "AI"> & {
  readonly LINUX_SANDBOX: DurableObjectNamespace<LinuxSandbox>;
  readonly BROWSER: DurableObjectNamespace<BrowserComputer>;
  readonly CODEMODE_SANDBOX: DurableObjectNamespace<CodemodeSandboxDurableObject>;
  /**
   * Cloudflare Email Service's `send_email` binding, which the owner adds to wrangler.jsonc once a sending domain is
   * onboarded (https://developers.cloudflare.com/email-service/api/send-emails/workers-api/). Absent, bots send none.
   */
  readonly EMAIL?: SendEmail;
  /**
   * Workers AI, which transcribes voice notes (src/voice.ts). wrangler.jsonc binds it for production and verify; a
   * deployment configured without it refuses a voice note in plain words, and it costs nothing.
   */
  readonly AI?: Ai;
};

/** The readable part of a workspace's address: its repository's name, or `bots`. */
const readableLocal = (repo: string): string =>
  (repo.split("/").at(-1) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24) || "bots";

export class Session extends DurableObject<SessionEnv> {
  #harness!: Harness;
  #agent!: Agent;
  #sandboxes!: SandboxProvider;
  #computer!: ComputerControls;
  /** Whether this instance already recorded the computer's use since the supervisor last read its disk. */
  #computerMarked = false;
  #pages!: PageStore;
  #activity!: WatchHandle<TaskGraph>;
  /** Tags each graph with the conversations its tasks work for, one graph at a time, in the order they came. */
  #tagger!: ActivityTagger;
  #tagging: Promise<unknown> = Promise.resolve();
  /**
   * What waits for the person, as Needs you counts it: the cards parked in the activity graph (questions and
   * approvals) and the Secure Forms. A person's workspace reports the sum to the directory, so their list of workspaces
   * shows it without opening each one.
   */
  readonly #waiting = { cards: 0, forms: 0 };
  #waitingReported: number | undefined;
  #waitingWrite: Promise<unknown> = Promise.resolve();
  /** Instructions waiting for their time, by schedule id; kept current from the commits. */
  readonly #scheduled = new ScheduledList();
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
  #alarmWrites: Promise<void> = Promise.resolve();
  #pendingDeletion = false;
  /**
   * The conversations a person removed in this object's life: their rows go at once, and every read of them — the
   * list, a deep link, a prompt — is refused until the restart that removes their rows from storage.
   */
  readonly #deleting = new Set<ConversationId>();

  /**
   * The workspace was deleted: its erasure began, or finished before this object opened. Nothing opens, every entry
   * point refuses, and nothing this object still holds in memory writes to its storage again.
   */
  #erased = false;
  /**
   * The open's pass over the retired Linux sandboxes, which a read of what remains waits for: what it did, `undefined`
   * when an earlier open already found none left, or the error that stopped it.
   */
  #linuxErasure: Promise<LinuxErasure | Error | undefined> = Promise.resolve(undefined);
  /** The erasure under way, which a second request for it joins. */
  #erasure: Promise<void> | undefined;
  #repositoryReset: { id: string; pending: Promise<boolean> } | undefined;
  #reopenAfterReset = false;
  #repositoryResetId?: string;
  /**
   * The workspace's deletion began before this object opened, and its erasure has not stopped it yet: it opens only to
   * be read for the erasure, and runs nothing, arms nothing and claims nothing meanwhile.
   */
  #deletionBegun = false;
  /** The workspace's computer, sandboxes and browser as this object reaches them, until its erasure begins. */
  readonly #reach = new OutsideReach(() => this.#refuseErased());

  /** The workspace a person created, which serves no repository; absent for a repository's. */
  #workspace: WorkspaceId | undefined;
  /** A retired shared instance's id: such a session opens only to be erased (`SessionIndex.retireInstances`). */
  #retiredInstance: string | undefined;
  /**
   * The Linux sandboxes the stored work-item document names, read as the session opened: an erasure records them with
   * the rest it releases, since the document that names them goes with the storage.
   */
  #workItemLinux: readonly string[] = [];
  /** The origin a person reached this session at last; absent until one does. */
  #origin: string | undefined;

  /** The repository this workspace serves through the GitHub connector; "" when it serves none. */
  get #repo(): string {
    if (this.#workspace !== undefined || this.#retiredInstance !== undefined) return "";
    return this.env.GITHUB_REPO;
  }

  get #index() {
    if (this.#workspace !== undefined)
      return this.env.SESSION_INDEX.getByName(`workspace:${this.#workspace}`);
    // A retired instance's own index held its GitHub App's credentials and its model sign-ins; its erasure empties it.
    if (this.#retiredInstance !== undefined)
      return this.env.SESSION_INDEX.getByName(`${RETIRED_INSTANCE_PREFIX}${this.#retiredInstance}`);
    return sessionIndex(this.env);
  }

  /**
   * Whether this workspace serves the repository this deployment is built from: only then is that repository the
   * agent's own code. A person's workspace serves none.
   */
  get #servesOwnCode(): boolean {
    return (
      this.#workspace === undefined &&
      this.env.GITHUB_REPO !== "" &&
      this.ctx.id.name === repoSessionName(this.env.GITHUB_REPO)
    );
  }

  constructor(ctx: DurableObjectState, env: SessionEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.#initialize());
  }

  async #initialize(): Promise<void> {
    this.#workspace = workspaceFromSessionName(this.ctx.id.name);
    this.#retiredInstance = retiredInstanceFromSessionName(this.ctx.id.name);
    // A deleted workspace opens nothing and writes nothing, not even the fallback alarm: its id left the directory, or
    // its erasure began and only that may go on (`eraseWorkspace`). A retired instance is one being deleted while the
    // instance directory lists it, and one deleted once it does not.
    const state =
      this.#workspace !== undefined
        ? await workspaceDirectory(this.env).workspaceState(this.#workspace)
        : this.#retiredInstance !== undefined
          ? (await instanceDirectory(this.env).instanceRetiring(this.#retiredInstance))
            ? "deleting"
            : "absent"
          : undefined;
    if (state !== undefined) {
      if (
        state === "absent" ||
        (state === "deleting" && (await this.ctx.storage.get(ERASURE)) !== undefined)
      ) {
        this.#erased = true;
        return;
      }
      this.#deletionBegun = state === "deleting";
    }
    if (this.ctx.id.name?.startsWith(REPO_SESSION_PREFIX)) {
      if ((await this.ctx.storage.get<Erasure>(ERASURE))?.resetId !== undefined) {
        this.#erased = true;
        return;
      }
      this.#repositoryResetId = await this.#index.repositoryResetId(this.ctx.id.name);
    }
    // A fallback before anything can throw: an object whose open or recovery fails is started again. A workspace being
    // deleted is woken by the erasure, not by itself.
    if (!this.#deletionBegun) {
      const fallback = Date.now() + HEARTBEAT_MS;
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > fallback) await this.ctx.storage.setAlarm(fallback);
    }

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    const pending = (await this.ctx.storage.get<PendingDeletion[]>(CONVERSATION_DELETIONS)) ?? [];
    // Two kinds of pending deletion, and the difference is what each may take with it. One a person asked for in the
    // app goes with the conversations its chat owns — the subagents it started — and is not announced: the person who
    // asked watched it happen. One the agent's own tool queued keeps whatever another conversation still reads.
    const fromApp = pending.flatMap((entry) =>
      typeof entry === "number" ? [] : [entry.id as ConversationId],
    );
    const requested = pending.flatMap((entry) => (typeof entry === "number" ? [entry] : []));
    const explicit = await storage.removeConversationsBeforeOpen(requested, "exact");
    const own = await storage.removeConversationsBeforeOpen(fromApp, "owned-tree");
    const gone = new Set([
      ...requested.filter((id) => !explicit.kept.some((keep) => keep.id === id)),
      ...own.deleted,
    ]);
    // Chats an older version let a person start or fork are not the session's, and nothing opens them: they go before
    // the Harness opens.
    // The conversations the retired work items ran in, read before the Harness opens: nothing defines their document.
    const retired = await retiredWork(storage, BACKGROUND_CONTEXT);
    this.#workItemLinux = retired.linuxSandboxes;
    const removed = await storage.removeConversationsBeforeOpen(
      await legacyConversations(storage),
      "owned-tree",
    );
    if (removed.deleted.length > 0 || removed.kept.length > 0) {
      console.log(
        JSON.stringify({ message: "Removed conversations the session does not hold", ...removed }),
      );
    }
    const sandboxes = this.#sandboxProvider();
    const reached: SandboxProvider = (id) => {
      this.#refuseErased();
      return this.#reach.wrap(sandboxes(id));
    };
    this.#computer = new ComputerControls(
      () => reached(computerId(this.ctx.id.toString())),
      async (computer) =>
        this.#harness === undefined
          ? {}
          : restoreComputer(
              this.#harness,
              computer,
              BACKGROUND_CONTEXT,
              this.#agent.mcpPort(),
              reportError,
            ),
    );
    // Published pages and results, in this object's own SQLite: they outlive the workspace's computer.
    this.#pages = sqlitePageStore(this.ctx.storage);
    const github = this.#github();
    const codeNamespace = this.env.CODEMODE_SANDBOX;
    // The day's spend and the condition a person was told about survive the object: a restart neither forgets the
    // spend nor says the same thing a second time.
    const spent = await this.ctx.storage.get<SpendState>(SPEND_STATE);
    this.#origin = await this.ctx.storage.get<string>(PUBLIC_ORIGIN);
    const sendEmail = this.#emailSender();
    const agent = createAgent({
      ...(this.#repo === "" ? {} : { repo: this.#repo }),
      // A verification deployment with no model key runs the scripted model (src/faux-model.ts).
      ...(modelRef(this.env.MAIN_MODEL).provider === FAUX_PROVIDER ? { models: fauxModels() } : {}),
      servesOwnCode: this.#servesOwnCode,
      // Each template records this session as its source, so deleting the workspace deletes the templates it shared.
      templates: templateStore(this.env, this.ctx.id.name),
      spend: {
        ...(spent === undefined ? {} : { state: spent }),
        save: (state: SpendState) => {
          // A turn that ends while the workspace is erased writes nothing back.
          if (this.#erased) return;
          void this.ctx.storage.put(SPEND_STATE, state);
          // The week's spend a person sees moves with every costed answer, and with a change of the pool.
          const usage = this.#agent?.spend.usage();
          if (usage !== undefined) this.#broadcast({ type: "session.spend", spend: usage });
        },
        // One quiet line in the session's conversation: no submission, so telling a person costs no model turn.
        say: (line: string) => {
          void this.#machineLine(line).catch((error: unknown) =>
            reportError("Reporting the paused model spend failed", error),
          );
        },
      },
      // The schedule tools end and move deliveries, which only the session's own Harness can do; it opens below.
      harness: () => this.#harness,
      triggerUrl: (id) => this.#triggerUrl(id),
      // Connected apps, MCP tokens and vault logins, sealed with the Worker's secret under this workspace's own key.
      secrets: secretBox(this.env.SECRETS_KEY, this.ctx.id.toString()),
      // The session list keeps the title, and reads it back as the title the session has: a stored one that names a
      // repository this deployment does not serve is no title, so a request names the session again.
      sessionTitles: this.#titles(),
      ...(sendEmail === undefined ? {} : { sendEmail }),
      version: this.env.VERSION.tag ?? "",
      mainModel: modelRef(this.env.MAIN_MODEL),
      workerModel: modelRef(this.env.WORKER_MODEL),
      maxSubagents: DEFAULT_MAX_SUBAGENTS,
      // Kept in storage, so a use an eviction came after is still read at the next look.
      computerUse: {
        mark: () => this.#computerUsed(),
        take: async () => {
          const used = (await this.ctx.storage.get<boolean>(COMPUTER_USED)) === true;
          if (used) await this.ctx.storage.delete(COMPUTER_USED);
          this.#computerMarked = false;
          return used;
        },
      },
      // Unique per session and valid as a Nimbus sandbox id component.
      sessionKey: this.ctx.id.toString(),
      sandboxes: reached,
      pages: this.#pages,
      // The computer's browser half, one per workspace like the Nimbus computer, named after the same session key.
      browser: {
        browser: this.#reach.wrap(browserPort(this.env.BROWSER, this.ctx.id.toString())),
        // On the origin people reach this session at, as a trigger's URL is (#noteOrigin).
        // It opens on the asking bot's screen.
        takeOverUrl: async (bot) => {
          const origin = this.#origin ?? "";
          return `${origin}${this.#apiBase}${BROWSER_PATH}?chat=${bot}`;
        },
      },
      conversations: {
        queueDeletion: (id, options) => this.#queueDeletion(id, options),
        closed: (id) => this.#closeScreen(id),
      },
      codemodeSandbox: new RemoteCodemodeSandbox({
        // One stateless isolate per script, so a worker doing JS computation does not stall another worker.
        remote: () => codeNamespace.get(codeNamespace.newUniqueId()),
      }),
      // The GitHub connector, where the workspace serves a repository: the `gh` tool reads through it.
      ...(github === undefined ? {} : { github }),
    });
    this.#agent = agent;
    agent.spend.pool((await this.ctx.storage.get<SpendPool>(SPEND_POOL))?.usd);
    this.#sandboxes = reached;
    // The workspace reads its settings from its own storage, once here and again whenever a person changes them.
    agent.spend.configure(readSettings((await this.#settings())?.text).settings);
    const harness = await Harness.open(
      storage,
      {
        ...agent.options,
        // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
        onReport: ({ error, ...report }) => {
          reportError("Harness reported a failure", error, report);
          // A supervisor that faulted leaves the session with nothing armed: it repairs itself here, at the next
          // opportunity, rather than going quiet.
          if (report.kind === "task_faulted" && report.task?.kind === TASK_KIND.supervisor) {
            void this.#supervise();
          }
        },
        // Called after open and whenever the next wake changes. With `onWake`, the Harness keeps no timer for
        // sleeps: the alarm calls `resume()`. A failed alarm write resets the object; it arms again on restart.
        onWake: (wake) => {
          void this.#arm(wake).catch(() => this.ctx.abort("Alarm write failed"));
          // Nothing armed at all — no live task, no sleep, no alarm: the session fixes that here, at the next
          // opportunity, instead of watching nothing in silence.
          if (!wake.active && wake.at === undefined) void this.#supervise();
        },
      },
      BACKGROUND_CONTEXT,
    );
    // The work items left the core with the coding agent: what is still live of them is stopped, and the
    // conversations they ran in become history (src/retired-work.ts). First, before any call below can resume the
    // scheduler, so nothing of theirs runs again.
    const retiredItems = await retireWorkItems(harness, retired.conversations, BACKGROUND_CONTEXT);
    if (retiredItems.aborted > 0 || retiredItems.stopped > 0 || retiredItems.closed > 0)
      console.log(JSON.stringify({ message: "Retired the work items", ...retiredItems }));
    // The Linux sandboxes those items ran in are destroyed behind the open, which waits for none of them
    // (src/linux-erasure.ts).
    this.#linuxErasure = this.#eraseLinuxSandboxes(harness, retired.linuxSandboxes);
    // A workspace being deleted reports nothing: a report is a submission, which would start its work again.
    if (requested.length > 0 && !this.#deletionBegun) {
      await harness.commit(async (tx) => {
        const { agents } = await tx.doc(Subagents, ROOT_CONVERSATION_ID);
        for (const [id, subagent] of Object.entries(agents))
          if (gone.has(subagent.conversationId)) delete agents[id];
      }, BACKGROUND_CONTEXT);
      const main = await harness.root(BACKGROUND_CONTEXT);
      for (const id of requested) {
        const kept = explicit.kept.find((item) => item.id === id);
        await main.submit(
          {
            type: "input",
            requestId: `conversation-deletion:${id}:${kept?.reason ?? "deleted"}`,
            content:
              kept === undefined
                ? `Conversation deletion result: chat ${id} was permanently deleted.`
                : `Conversation deletion result: chat ${id} was not deleted because ${kept.reason}.`,
          },
          BACKGROUND_CONTEXT,
        );
      }
      await this.ctx.storage.delete(CONVERSATION_DELETIONS);
    }

    // The session's main conversation is opened here, before the supervisor is armed: the supervisor's task names it
    // as its owner, and a task needs its owner to exist. Opening it here keeps that write out of the alarm and report
    // callbacks, where a second document write can collide with the Harness's own commit.
    await harness.root(BACKGROUND_CONTEXT);
    // Today's connectors and MCP servers become the workspace's apps once (docs/adr/0002-connectors.md), before
    // anything signs a request or lists a tool.
    const migrated = await migrateApps(harness, BACKGROUND_CONTEXT);
    if (migrated > 0)
      console.log(JSON.stringify({ message: "Moved connectors into apps", migrated }));
    // The apps' MCP tools are in the registry before any bot is configured or runs, built from the lists the
    // servers answered when they were added: no server is asked at a start.
    agent.mcp.refresh(serversOf(await readApps(harness, BACKGROUND_CONTEXT), CATALOG));

    // Read committed chat markers outside the upgrade transaction. A snapshot takes the same session lane.
    const conversations = await harness.commit(async (tx) => {
      const records: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        records.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return records;
    }, BACKGROUND_CONTEXT);
    // Each chat a person keeps, with the agent its template gave it, if any.
    const personChats = new Map<ConversationId, BotAgent | undefined>();
    const slackThreads = new Set<ConversationId>();
    for (const record of conversations) {
      // A Slack thread's conversation is owned by its bot and runs the main agent, as a Slack thread runs it.
      if (
        record.owner !== undefined &&
        (await isSlackThread(harness, record.id, BACKGROUND_CONTEXT))
      ) {
        slackThreads.add(record.id);
        continue;
      }
      if (
        record.id === ROOT_CONVERSATION_ID ||
        record.owner !== undefined ||
        record.parent !== undefined
      )
        continue;
      const chat = await harness.snapshot(PersonChat, record.id, BACKGROUND_CONTEXT);
      if (chat?.chat === true) personChats.set(record.id, chat.agent);
    }

    // Update configuration before resume can run any work with the old model.
    await harness.commit(async (tx) => {
      for (const { id } of conversations) {
        if (id === ROOT_CONVERSATION_ID) continue;
        if (slackThreads.has(id)) {
          const { model, tools } = await tx.doc(AgentDoc, id);
          if (
            model?.provider !== agent.mainModel.provider ||
            model?.modelId !== agent.mainModel.modelId ||
            !Array.isArray(tools) ||
            !agent.slackThreadTools.every((name) => tools.includes(name))
          ) {
            await agent.configureSlackThread(tx, id);
          }
          continue;
        }
        if (personChats.has(id)) {
          const stored = await tx.doc(AgentDoc, id);
          // A bot made from a template with an agent runs that agent: it is compared with it, not with the main agent.
          const template = personChats.get(id);
          if (template !== undefined) {
            if (!agent.runsBotAgent(stored, template)) await agent.configureBot(tx, id, template);
            continue;
          }
          const { model, tools, extensions } = stored;
          // A chat runs the main agent: a new model, or a tool the main agent gained (its computer's, say), reaches it
          // here, as it reaches the main conversation below.
          if (
            model?.provider !== agent.mainModel.provider ||
            model?.modelId !== agent.mainModel.modelId ||
            !Array.isArray(tools) ||
            !agent.mainTools.every((name) => tools.includes(name)) ||
            !Array.isArray(extensions) ||
            !agent.mainExtensions.every((name) => extensions.includes(name))
          ) {
            await agent.configureMain(tx, id);
          }
          continue;
        }
        await agent.upgradeIdleWorker(tx, id);
        // A worker or a subagent stored before approvals existed passes the gate from its next call.
        await selectApprovals(tx, id);
        const { model } = await tx.doc(AgentDoc, id);
        if (model !== undefined && model.provider !== agent.workerModel.provider) {
          await configure(tx, id, { model: agent.workerModel });
        }
      }
      if ((await tx.conversation(ROOT_CONVERSATION_ID)) === undefined) return;
      const stored = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID);
      const tools = stored.tools;
      const extensions = stored.extensions;
      const current =
        stored.model?.provider === agent.mainModel.provider &&
        stored.model.modelId === agent.mainModel.modelId &&
        stored.thinkingLevel === agent.mainThinking &&
        Array.isArray(tools) &&
        agent.mainTools.every((name) => tools.includes(name)) &&
        Array.isArray(extensions) &&
        agent.mainExtensions.every((name) => extensions.includes(name));
      if (!current) await agent.configureMain(tx);
    }, BACKGROUND_CONTEXT);

    // A storage error closes the harness. Reset the object so the next event reopens it.
    void harness.closed.then((end) => {
      if (end.kind === "failed") this.ctx.abort("Harness failed");
    });

    let activity: WatchHandle<TaskGraph> | undefined;
    try {
      this.#harness = harness;
      activity = await harness.watchTaskGraph(BACKGROUND_CONTEXT);
      this.#activity = activity;
      this.#tagger = new ActivityTagger(harnessActivityReader(harness), BACKGROUND_CONTEXT);
      // What waits for the person as the session opens; the watch calls only with later changes.
      this.#waiting.forms = (await harness.snapshot(Vault, BACKGROUND_CONTEXT))?.forms.length ?? 0;
      this.#tag(activity.value).then(
        (graph) => this.#countWaiting("cards", waitingCards(graph)),
        (error: unknown) => reportError("Counting what waits for the person failed", error),
      );
      activity.start(async (call) => {
        if (call.kind !== "value") return;
        const tagged = this.#tag(call.value);
        await tagged.then((graph) => {
          this.#broadcast({ type: "session.activity", activity: graph });
          this.#countWaiting("cards", waitingCards(graph));
        });
      });
      // Subagents are created by background tool tasks, not client commands.
      // Notify connected clients when their conversation records are committed.
      harness.observeCommits({
        advance: (publication) => {
          let scheduledChanged = false;
          let libraryChanged = false;
          for (const change of publication.changes) {
            if (
              change.type === "task" &&
              change.value.kind === DeliverScheduledInstruction.definition.name
            ) {
              scheduledChanged = this.#scheduled.track(change.value) || scheduledChanged;
              continue;
            }
            // A person's chat that the naming task titled is a change of the list.
            if (change.type === "document") {
              // A routine's run started or ended, or a cancel retired its history with it.
              if (
                change.record.kind === RoutineRuns.definition.kind &&
                change.record.key !== undefined
              ) {
                const runs =
                  change.kind === "change"
                    ? (change.value as unknown as { runs: ScheduledRun[] }).runs
                    : [];
                scheduledChanged =
                  this.#scheduled.runs(change.record.key, runs) || scheduledChanged;
                continue;
              }
              if (change.kind !== "change") continue;
              // A paused or resumed instruction: the list a person sees marks it, or no longer does.
              if (change.record.kind === PausedSchedules.definition.kind) {
                const { paused } = change.value as unknown as { paused: ScheduledInstruction[] };
                scheduledChanged = this.#scheduled.pause(paused) || scheduledChanged;
                continue;
              }
              // A chat a person started, named by its first message or by the person: the row and the open heading
              // take the name, and the row takes the attributes the person set on it.
              if (change.record.kind === PERSON_CHAT_KIND) {
                const chat = change.value as unknown as PersonChatValue;
                if (change.conversationId !== undefined && chat.chat === true) {
                  this.#broadcast({
                    type: "conversation.created",
                    conversation: conversationSummary(
                      { id: change.conversationId },
                      chatSummary(chat, change.conversationId),
                    ),
                  });
                }
                continue;
              }
              // A bot published to the Library, or a person shared, unshared or removed an item.
              if (change.record.kind === LIBRARY_KIND) {
                libraryChanged = true;
                continue;
              }
              // A Secure Form asked for, answered or withdrawn: the app shows the ones still waiting.
              if (change.record.kind === VAULT_KIND) {
                const vault = change.value as unknown as { forms: readonly SecureForm[] };
                this.#broadcast({ type: "session.forms", forms: vault.forms.map(formSummary) });
                this.#countWaiting("forms", vault.forms.length);
                continue;
              }
              continue;
            }
            // A bot said something: its row shows its last line now, on every client. A line it said in a turn for a
            // group is the group's, so the row reads its own chat for the line.
            if (change.type === "entry") {
              if (entrySaid(change.value) !== undefined)
                void this.#sayInRow(change.value.conversationId).catch((error: unknown) =>
                  reportError("Sending a row's last line failed", error),
                );
              continue;
            }
            if (change.type !== "conversation" || change.value.owner === undefined) continue;
            this.#broadcast({
              type: "conversation.created",
              conversation: conversationSummary(change.value),
            });
          }
          if (scheduledChanged) {
            this.#broadcast({
              type: "session.scheduled",
              scheduled: this.#scheduled.list(),
            });
          }
          if (libraryChanged) {
            void this.#library().then(
              (library) => this.#broadcast({ type: "session.library", library }),
              (error: unknown) => reportError("Sending the Library failed", error),
            );
          }
        },
        end: () => {},
      });
      // Bots configured before a server was added, or by an older version, get its tools' names.
      await syncMcp(this.#apps());
      // After the observer, so no commit falls between; a task seen by both is set twice to the same entry.
      await this.#loadScheduled();
      await this.#restoreViews();
      // A workspace being deleted is open only for its erasure to read it: nothing of its work starts again.
      if (this.#deletionBegun) return;
      await this.#claimEmailAddress(harness);
      if (gone.size > 0 && this.#connections().length > 0) await this.#broadcastSessionSnapshot();
      // Armed before `resume()` runs anything, as for any call that can start work.
      await this.#arm(harness.wake());
      // Continue work a lost instance left, and make due sleeps runnable.
      harness.resume();
      // The session's next look is armed: one durable task, which an earlier instance's sleep carries or which starts
      // now and looks on its own schedule.
      await this.#supervise();
    } catch (error) {
      await activity?.stop();
      await harness.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (this.#reopenAfterReset) this.ctx.abort("Reopen the reset repository workspace");
    if (this.#erased || this.#deletionBegun) return json({ error: "Not found" }, 404);
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    await this.#noteOrigin(request.url);
    const query = new URL(request.url).searchParams;
    const from = query.get("fromEntryId");
    const fromEntryId = from === null ? undefined : Number(from);
    if (fromEntryId !== undefined && (!Number.isSafeInteger(fromEntryId) || fromEntryId < 1))
      return json({ error: "fromEntryId must be a positive integer" }, 400);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const connectionId = query.get("_pk") || crypto.randomUUID();

    // A socket opened with a device token carries its id, so revoking that device closes it (`closeDevice`).
    const device = request.headers.get(DEVICE_HEADER);
    this.ctx.acceptWebSocket(server, device === null || device === "" ? [] : [deviceTag(device)]);
    // A cached web client that missed the reset cannot safely replay its outbox. Force it to reload.
    if (
      this.#repositoryResetId !== undefined &&
      request.headers.has("Origin") &&
      !query.has("resetId")
    ) {
      server.close(1002, REPOSITORY_RESET_CLOSE);
      return new Response(null, { status: 101, webSocket: client });
    }
    const identity = request.headers.get(IDENTITY_HEADER);
    const draftPrincipal = request.headers.get(DRAFT_PRINCIPAL_HEADER);
    setConnectionState(server, {
      username: usernameForConnection(connectionId, request),
      ...(identity === null || identity === "" ? {} : { identity }),
      ...(draftPrincipal === null || draftPrincipal === "" ? {} : { draftPrincipal }),
    });
    // The Worker admitted the device before it reached here: a revocation that finished in between found no socket of
    // its to close, so the session asks the directory again now that the socket is registered under the device's tag.
    if (
      device !== null &&
      device !== "" &&
      !(await deviceDirectory(this.env).deviceSignedIn(device, Date.now(), deviceIssuedAt(request)))
    ) {
      server.close(1008, DEVICE_SIGNED_OUT);
      return new Response(null, { status: 101, webSocket: client });
    }
    try {
      const resume = (query.get("resetId") || undefined) === this.#repositoryResetId;
      await this.#connect(server, resume ? (fromEntryId as EntryId | undefined) : undefined);
    } catch (error) {
      reportError("Session WebSocket connection failed", error);
      try {
        server.close(1011, "Session setup failed");
      } catch {
        // The accepted socket may already have closed while setup was running.
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /** The sandboxes: the sandbox Worker's NimbusSession objects, bound by `script_name`. */
  #sandboxProvider(): SandboxProvider {
    return nimbusSandboxes(Nimbus.fromEnv({ ...this.env }, NIMBUS_CONFIG), this.env.NIMBUS_SESSION);
  }

  /** Destroys a retired Linux sandbox: its container stops and its files go. Nothing opens one any more. */
  #destroyLinuxSandbox(id: string, reason: string): Promise<void> {
    return this.env.LINUX_SANDBOX.getByName(id).destroy(reason);
  }

  /** The pass that destroys the Linux sandboxes this session's records name; done for good once it found none left. */
  async #eraseLinuxSandboxes(
    harness: Harness,
    named: readonly string[],
  ): Promise<LinuxErasure | Error | undefined> {
    try {
      if ((await this.ctx.storage.get<boolean>(LINUX_SANDBOXES_ERASED)) === true) return undefined;
      const erasure = await eraseLinuxSandboxes(
        harness,
        named,
        (id) => this.#destroyLinuxSandbox(id, LINUX_RETIRED),
        BACKGROUND_CONTEXT,
        (id, error) => reportError(`Destroying the Linux sandbox ${id} failed`, error),
      );
      console.log(
        JSON.stringify({
          message: "Erased the Linux sandboxes",
          session: this.ctx.id.name ?? this.ctx.id.toString(),
          ...erasure,
        }),
      );
      if (erasure.failed === 0 && erasure.remaining === 0)
        await this.ctx.storage.put(LINUX_SANDBOXES_ERASED, true);
      return erasure;
    } catch (error) {
      // The next open runs the pass again.
      reportError("Erasing the Linux sandboxes failed", error);
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * How many records of this session still name a Linux sandbox, once the pass this open started has run: what the
   * pass left (its assignments, and the work-item document's sandboxes it could not destroy), and what a workspace
   * being erased has still to release. A pass that failed is an error, never a count. `GET /api/linux-sandboxes` sums it over every
   * session; the `LinuxSandbox` class is deleted only once that is 0.
   */
  async linuxSandboxes(): Promise<LinuxSandboxCount> {
    const erasure = await this.ctx.storage.get<Erasure>(ERASURE);
    const releasing = (erasure?.sandboxes ?? []).filter(({ kind }) => kind === "linux").length;
    if (this.#erased) return { remaining: releasing };
    const pass = await this.#linuxErasure;
    if (pass instanceof Error) throw new Error(`The Linux sandboxes' pass failed: ${pass.message}`);
    return {
      remaining:
        releasing +
        (pass?.remaining ?? (await countLinuxAssignments(this.#harness, BACKGROUND_CONTEXT))),
    };
  }

  /**
   * The GitHub client of the one repository this deployment serves; `undefined` while it is not configured, and in
   * the session of a repository the deployment served before: its alarms still fire, and what it holds belongs to
   * that repository, so it gets no client for another one.
   */
  #github(): GitHubPort | undefined {
    // A workspace a person created serves no repository: the deployment's token is the repository workspace's alone.
    if (this.#workspace !== undefined || this.#retiredInstance !== undefined) return undefined;

    const { GITHUB_REPO: repo, GITHUB_TOKEN: token } = this.env;
    const name = this.ctx.id.name;
    const formerRepository =
      name !== undefined && name.startsWith(REPO_SESSION_PREFIX) && name !== repoSessionName(repo);
    return repo === "" || token === undefined || token === "" || formerRepository
      ? undefined
      : githubClient({ token });
  }

  /** Counts what waits for the person, and tells a person's workspace directory when the sum changed. */
  #countWaiting(kind: "cards" | "forms", count: number): void {
    this.#waiting[kind] = count;
    const workspace = this.#workspace;
    const pending = this.#waiting.cards + this.#waiting.forms;
    if (workspace === undefined || pending === this.#waitingReported) return;
    this.#waitingReported = pending;
    // One write at a time, in the order the counts came, so the directory ends on the last one.
    this.#waitingWrite = this.#waitingWrite
      .then(() => workspaceDirectory(this.env).setWorkspacePending(workspace, pending))
      .catch((error: unknown) => reportError("Reporting what waits for the person failed", error));
  }

  /** Where the session's title is kept: a person's workspace keeps it in the directory its person's list reads. */
  #titles(): SessionTitlePort {
    const workspace = this.#workspace;
    if (workspace !== undefined) {
      const directory = workspaceDirectory(this.env);
      return {
        title: async () => directory.workspaceTitle(workspace),
        store: async (title) => {
          await directory.setWorkspaceTitle(workspace, title);
        },
      };
    }
    return {
      title: async () => this.#index.title(REPO_SESSION_ID, this.#repo),
      store: async (title) => {
        await this.#index.setTitle(REPO_SESSION_ID, Date.now(), title);
      },
    };
  }

  /** The bot this personal workspace opens by default. Repository links keep their Main. */
  async primaryBot(): Promise<number> {
    this.#refuseErased();
    if (this.#workspace === undefined) return ROOT_CONVERSATION_ID;
    const choice = (await this.#harness.snapshot(PrimaryBot, BACKGROUND_CONTEXT))?.conversationId;
    if (choice === undefined || this.#deleting.has(choice)) return ROOT_CONVERSATION_ID;
    const chat = await this.#harness.snapshot(PersonChat, choice, BACKGROUND_CONTEXT);
    return chat?.chat === true && chat.members === undefined && chat.archived !== true
      ? choice
      : ROOT_CONVERSATION_ID;
  }

  async choosePrimaryBot(
    conversationId: number,
  ): Promise<{ ok: true; conversationId: number } | { ok: false; error: string }> {
    this.#refuseErased();
    const id = conversationId as ConversationId;
    const chosen = await this.#harness.commit(async (tx) => {
      if (id !== ROOT_CONVERSATION_ID) {
        const row = await tx.conversation(id);
        if (
          row === undefined ||
          row.owner !== undefined ||
          row.parent !== undefined ||
          this.#deleting.has(id)
        )
          return false;
        const chat = await tx.doc(PersonChat, id);
        if (chat.chat !== true || chat.members !== undefined || chat.archived === true)
          return false;
      }
      const primary = await tx.doc(PrimaryBot);
      if (id === ROOT_CONVERSATION_ID) delete primary.conversationId;
      else primary.conversationId = id;
      return true;
    }, BACKGROUND_CONTEXT);
    if (!chosen) return { ok: false, error: "Choose an active bot from this workspace." };
    await this.#broadcastSessionSnapshot();
    return { ok: true, conversationId };
  }

  /** The workspace's settings as a person set them; absent while they set none. */
  #settings(): Promise<SettingsDocument | undefined> {
    return this.ctx.storage.get<SettingsDocument>(SETTINGS);
  }

  /** One quiet line in the session's conversation: the host saying what it did, with no request in it. */
  async #machineLine(text: string): Promise<void> {
    // Before the harness of this instance is open there is no conversation to write to.
    if (this.#harness === undefined) return;
    // The session's main conversation, opened when nothing has opened it yet: the line belongs there.
    const root = await this.#harness.root(BACKGROUND_CONTEXT);
    await this.#harness.commit(
      (tx) =>
        tx.appendEntry(root.id, {
          kind: PERSON_INPUT_KIND,
          data: { author: "", text, images: [], at: Date.now() },
        }),
      BACKGROUND_CONTEXT,
    );
  }

  /** Records that a bot used the computer, once per instance until the supervisor reads its disk. */
  #computerUsed(): void {
    // A turn that ends while the workspace is erased writes nothing back.
    if (this.#computerMarked || this.#erased) return;
    this.#computerMarked = true;
    void this.ctx.storage.put(COMPUTER_USED, true).catch((error: unknown) => {
      this.#computerMarked = false;
      reportError("Recording the computer's use failed", error);
    });
  }

  /** The computer as Settings → Computer shows it: its disk, and a recovery or reset under way. */
  async computerView(): Promise<ComputerView> {
    return this.#computer.view();
  }

  /**
   * Recovers or resets the workspace's computer (src/computer.ts), one at a time, and says so in the main conversation.
   * The conversations, the browser's sign-ins and the workspace's apps are outside the computer and stay as they were.
   */
  async controlComputer(input: {
    readonly action: ComputerAction;
    readonly by: string;
  }): Promise<ComputerOutcome> {
    const outcome =
      input.action === "recover"
        ? await this.#computer.recover()
        : await this.#computer.reset(`reset by ${input.by} in Settings`);
    if (outcome.ok) await this.#machineLine(computerLine(input.action, input.by, outcome));
    return outcome;
  }

  /** The week's spend against the workspace's pool, and who set the pool and when. */
  async spendView(): Promise<
    SpendUsage & { readonly pool?: { readonly by: string; readonly at: number } }
  > {
    this.#refuseErased();
    const pool = await this.ctx.storage.get<SpendPool>(SPEND_POOL);
    return {
      ...this.#agent.spend.usage(),
      ...(pool === undefined ? {} : { pool: { by: pool.by, at: pool.at } }),
    };
  }

  /**
   * Sets the workspace's weekly pool, or clears it with `undefined`. It is the workspace's, not a repository's, so it
   * is kept here; the watch enforces it at once, as it does a lowered daily ceiling.
   */
  async setSpendPool(input: {
    readonly usd: number | undefined;
    readonly by: string;
  }): Promise<{ ok: true; spend: SpendUsage } | { ok: false; error: string }> {
    this.#refuseErased();
    if (
      input.usd !== undefined &&
      (!Number.isFinite(input.usd) || input.usd < 0 || input.usd > MAX_WEEKLY_POOL_USD)
    ) {
      return {
        ok: false,
        error: `the weekly pool must be a number of US dollars from 0 to ${MAX_WEEKLY_POOL_USD}`,
      };
    }
    if (input.usd === undefined) await this.ctx.storage.delete(SPEND_POOL);
    else {
      const pool: SpendPool = { usd: input.usd, by: input.by, at: Date.now() };
      await this.ctx.storage.put(SPEND_POOL, pool);
    }
    this.#agent.spend.pool(input.usd);
    return { ok: true, spend: this.#agent.spend.usage() };
  }

  /**
   * The workspace's settings, as the app shows and edits them: the keys it may hold, and the document in force. The
   * keys stand where a repository's file keys stood, so the app reads both shapes one way.
   */
  async configView(): Promise<{
    readonly file: { readonly keys: readonly string[] };
    readonly override?: {
      readonly text: string;
      readonly by: string;
      readonly at: number;
      readonly keys: readonly string[];
    };
  }> {
    this.#refuseErased();
    const stored = await this.#settings();
    return {
      file: { keys: SETTINGS_KEYS },
      ...(stored === undefined
        ? {}
        : {
            override: {
              text: stored.text,
              by: stored.by,
              at: stored.at,
              keys: settingsKeysOf(stored.text),
            },
          }),
    };
  }

  /** Sets the workspace's settings, refusing a document that names anything but a setting or a value it cannot be. */
  async setConfigOverride(input: {
    readonly text: string;
    readonly by: string;
  }): Promise<{ ok: true; keys: readonly string[] } | { ok: false; error: string }> {
    this.#refuseErased();
    let parsed: ReturnType<typeof parseSettings>;
    try {
      parsed = parseSettings(input.text);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    await this.ctx.storage.put(SETTINGS, {
      text: input.text,
      by: input.by,
      at: Date.now(),
    } satisfies SettingsDocument);
    // Obeyed now: a mute or a ceiling reaches the work in the same breath.
    this.#agent?.spend.configure(parsed.settings);
    await this.#machineLine(settingsSetLine(input.by, parsed.keys));
    await this.#broadcastSessionSnapshot();
    return { ok: true, keys: parsed.keys };
  }

  /** Clears the settings: no ceiling and no mute, as a workspace without any starts. */
  async clearConfigOverride(by: string): Promise<{ readonly ok: true }> {
    this.#refuseErased();
    const stored = await this.#settings();
    await this.ctx.storage.delete(SETTINGS);
    this.#agent?.spend.configure(readSettings(undefined).settings);
    if (stored !== undefined) {
      await this.#machineLine(settingsClearedLine(by));
      await this.#broadcastSessionSnapshot();
    }
    return { ok: true };
  }

  /**
   * Keeps the origin a request through the Worker named, so a trigger made by a bot, and the browser's take-over link,
   * can say its full URL.
   */
  async #noteOrigin(url: string): Promise<void> {
    const origin = new URL(url).origin;
    if (origin === this.#origin) return;
    this.#origin = origin;
    await this.ctx.storage.put(PUBLIC_ORIGIN, origin);
  }

  /** A trigger's URL: on the origin people reach this session at, once one has; its path until then. */
  #triggerUrl(id: string): string {
    return `${this.#origin ?? ""}${triggerPath(
      id,
      this.#workspace === undefined ? undefined : { workspace: this.#workspace },
    )}`;
  }

  /** Whether a conversation is one of this workspace's bots: the main conversation, or a chat a person keeps. */
  async #isBot(id: ConversationId): Promise<boolean> {
    if (this.#deleting.has(id)) return false;
    if (id === ROOT_CONVERSATION_ID) return true;
    const record = await this.#harness.commit((tx) => tx.conversation(id), BACKGROUND_CONTEXT);
    return record !== undefined && (await isChat(this.#harness, id, BACKGROUND_CONTEXT));
  }

  /** The workspace's bots: the main conversation and the chats people keep. */
  async #bots(): Promise<ConversationId[]> {
    const records = await this.#harness.commit(async (tx) => {
      const found: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        found.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return found;
    }, BACKGROUND_CONTEXT);
    const bots: ConversationId[] = [];
    for (const record of records) {
      if (record.owner !== undefined || record.parent !== undefined) continue;
      if (await this.#isBot(record.id)) bots.push(record.id);
    }
    return bots;
  }

  /** What the workspace's apps need of this session: its Harness, its sealed box, its MCP registry and its bots. */
  #apps(): AppsHost {
    return {
      harness: this.#harness,
      secrets: this.#agent.secrets,
      mcp: this.#agent.mcp,
      mcpPort: this.#agent.mcpPort,
      bots: () => this.#bots(),
      computer: () => this.#sandboxes(computerId(this.ctx.id.toString())),
      slackUrl: () => this.#triggerUrl(SLACK_EVENTS_HOOK),
      selector: this.#selector(),
      origin: () => this.#origin,
      clientDocument: this.env.OAUTH_CLIENT_DOCUMENT ?? "",
      context: BACKGROUND_CONTEXT,
    };
  }

  /** Which workspace this is, as a sign-in's link and state name it. */
  #selector(): WorkspaceSelector {
    return this.#workspace !== undefined
      ? { kind: "workspace", id: this.#workspace }
      : { kind: "repo" };
  }

  /**
   * A sign-in's start link opened in a browser (`/api/hooks/oauth/start/<id>`): the provider's page to send it to, and
   * the cookie that binds that browser to the sign-in.
   */
  async oauthStart(
    id: string,
  ): Promise<{ readonly location: string; readonly cookie: string } | { readonly error: string }> {
    this.#refuseErased();
    return openSignIn(oauthHostOf(this.#apps()), id);
  }

  /**
   * The provider sent the browser back (`/api/hooks/oauth/callback`): the account is signed in, its server's tools are
   * listed with it and enabled in every bot, or the provider's words say why not.
   */
  async oauthCallback(callback: Callback): Promise<CallbackOutcome> {
    this.#refuseErased();
    return completeSignIn(this.#apps(), callback, reportError);
  }

  /**
   * A person's Settings screen: the workspace's connected apps, MCP servers and vault, and the answer to a Secure Form.
   * Answers with what the screen shows after the change, never a credential.
   */
  async apps(request: AppsRequest, origin?: string): Promise<AppsAnswer> {
    this.#refuseErased();
    if (origin !== undefined) await this.#noteOrigin(origin);
    return appsOperation(this.#apps(), request);
  }

  /**
   * A call of Slack's Events API to this workspace (src/slack.ts): verified with the Slack app's signing secret, then
   * answered, ignored, or admitted to its thread's conversation. The bot's run is not awaited.
   */
  async slackEvent(request: SlackRequest): Promise<SlackEventOutcome> {
    this.#refuseErased();
    // Armed before admitting work, as for a prompt.
    await this.#arm({ ...this.#harness.wake(), active: true });
    return receiveSlackEvent(
      this.#harness,
      this.#agent.secrets,
      request,
      (tx, id) => this.#agent.configureSlackThread(tx, id),
      // The gate a work turn reads: a message that arrives while the workspace may not spend is kept, not run.
      () => this.#agent.spend.work(),
      Math.floor(Date.now() / 1000),
      BACKGROUND_CONTEXT,
    );
  }

  /**
   * The way out of the workspace's sandboxes (src/sandbox/egress.ts): the sandbox Worker asks, for each HTTPS request a
   * sandbox of this workspace makes, which hosts the workspace signs and the header that signs this request: a read or
   * git's transport, never a write (`egressSigns`). The header is added in the sandbox Worker as the request leaves, so
   * a connector's credential never reaches the computer.
   */
  async signEgress(url: string, method: string): Promise<EgressAnswer> {
    this.#refuseErased();
    const signers = await readSigners(this.#harness, BACKGROUND_CONTEXT);
    return egressAnswer(
      signers,
      { box: this.#agent.secrets, tokens: this.#agent.tokens },
      url,
      method,
    );
  }

  /** Every event trigger of the workspace's bots, with the URL each one's calls go to, and `expired` once its until passed. */
  async triggers(origin: string): Promise<{
    readonly triggers: ReadonlyArray<
      TriggerSummary & { readonly url: string; readonly expired?: true }
    >;
  }> {
    this.#refuseErased();
    await this.#noteOrigin(origin);
    const triggers = await listTriggers(this.#harness, await this.#bots(), BACKGROUND_CONTEXT);
    const now = Date.now();
    return {
      triggers: triggers.map((trigger) => ({
        ...trigger,
        url: this.#triggerUrl(trigger.id),
        ...(triggerExpired(trigger, now) ? { expired: true as const } : {}),
      })),
    };
  }

  /**
   * A person makes a trigger on one of the workspace's bots, the main conversation when they name none. The answer
   * carries the key and the email alias (with the address it makes, while the workspace takes email), which nothing
   * stores: this is the one time they are shown. `until`, `match`, `batchMinutes` and `workflow` come as the request
   * sent them, and are checked here.
   */
  async createTrigger(input: {
    readonly origin: string;
    readonly conversationId?: number;
    readonly instruction: string;
    readonly by: string;
    readonly until?: unknown;
    readonly match?: unknown;
    readonly batchMinutes?: unknown;
    readonly workflow?: unknown;
  }): Promise<
    | {
        readonly ok: true;
        readonly made: MadeTrigger & { readonly url: string; readonly email?: string };
      }
    | { readonly ok: false; readonly error: string }
  > {
    this.#refuseErased();
    await this.#noteOrigin(input.origin);
    try {
      const made = await createTrigger(
        this.#harness,
        {
          conversationId: (input.conversationId ?? ROOT_CONVERSATION_ID) as ConversationId,
          instruction: input.instruction,
          by: input.by,
          attributes: attributesFrom(input),
        },
        (id) => this.#isBot(id),
        BACKGROUND_CONTEXT,
      );
      const email = await triggerEmailAddress(made.emailAlias, this.#harness, BACKGROUND_CONTEXT);
      return {
        ok: true,
        made: {
          ...made,
          url: this.#triggerUrl(made.trigger.id),
          ...(email === undefined ? {} : { email }),
        },
      };
    } catch (error) {
      if (error instanceof TriggerRefusal) return { ok: false, error: error.message };
      throw error;
    }
  }

  /** Deletes a trigger; true when one was deleted. */
  async deleteTrigger(id: string): Promise<{ readonly deleted: boolean }> {
    this.#refuseErased();
    return { deleted: await deleteTrigger(this.#harness, id, BACKGROUND_CONTEXT) };
  }

  /**
   * A call to one of this workspace's triggers. Accepted once the event is durably admitted to its bot's conversation
   * as a follow-up; the bot's run is not awaited. A trigger whose bot a person is deleting is unknown already.
   */
  async hook(call: {
    readonly triggerId: string;
    readonly key: string;
    readonly event: TriggerEvent;
  }): Promise<EventOutcome> {
    this.#refuseErased();
    const conversationId = triggerConversation(call.triggerId);
    if (conversationId === undefined || this.#deleting.has(conversationId))
      return { kind: "unknown" };
    // Armed before admitting work, as for a prompt.
    await this.#arm({ ...this.#harness.wake(), active: true });
    // The gate a work turn reads: a ceiling reached, a provider's refusal or a person's mute (which means "act on
    // nothing") refuses the event, and the sender's retry after the pause finds it open.
    return deliverWebhook(this.#harness, call, () => this.#agent.spend.work(), BACKGROUND_CONTEXT);
  }

  /**
   * The workspace's address, kept in its own document where every bot's prompt reads it: given once by the directory,
   * and the same for good. Without `EMAIL_DOMAIN` the workspace has none, and its bots are told nothing of email.
   */
  async #claimEmailAddress(harness: Harness): Promise<void> {
    const domain = (this.env.EMAIL_DOMAIN ?? "").toLowerCase();
    const name = this.ctx.id.name;
    const kept = (await harness.snapshot(WorkspaceEmail, BACKGROUND_CONTEXT))?.address;
    // Email turned off: the bots stop giving out an address that takes no mail. The directory keeps it, so turning
    // email on again gives the workspace the same one.
    if (domain === "" || name === undefined) {
      if (kept !== undefined)
        await harness.commit(async (tx) => {
          delete (await tx.doc(WorkspaceEmail)).address;
        }, BACKGROUND_CONTEXT);
      return;
    }
    // Given once: an open that finds it on this domain asks the directory nothing.
    if (kept?.endsWith(`@${domain}`) === true) return;
    const local = await sessionIndex(this.env).emailAddress(
      name,
      readableLocal(this.#repo),
      Date.now(),
    );
    const address = `${local}@${domain}`;
    await harness.commit(async (tx) => {
      const stored = await tx.doc(WorkspaceEmail);
      if (stored.address !== address) stored.address = address;
    }, BACKGROUND_CONTEXT);
  }

  /** Cloudflare's `send_email` binding as the bots' sender, or `undefined` while the owner has not added it. */
  #emailSender(): EmailSender | undefined {
    const binding = this.env.EMAIL;
    if (binding === undefined) return undefined;
    return async (message) => {
      const sent = await binding.send({
        from:
          message.from.name === undefined
            ? message.from.address
            : { email: message.from.address, name: message.from.name },
        to: [...message.to],
        ...(message.cc.length === 0 ? {} : { cc: [...message.cc] }),
        subject: message.subject,
        text: message.text,
        ...(message.inReplyTo === undefined
          ? {}
          : { headers: { "In-Reply-To": message.inReplyTo, References: message.inReplyTo } }),
      });
      return { messageId: sent.messageId };
    };
  }

  /**
   * A message to the workspace's address, routed by the Worker's `email()` handler (src/email-route.ts): it reaches the
   * bot it is for, with its attachments on the workspace's computer.
   */
  async email(email: InboundEmail): Promise<{ readonly result: string }> {
    this.#refuseErased();
    await this.#arm({ ...this.#harness.wake(), active: true });
    const delivery = await deliverEmail(
      this.#harness,
      this.#sandboxes(computerId(this.ctx.id.toString())),
      email,
      // The gate an event trigger reads: mail that arrives while the workspace may not spend is kept, not run.
      () => this.#agent.spend.work(),
      BACKGROUND_CONTEXT,
    );
    return {
      result:
        delivery.kind === "ignored"
          ? `ignored: ${delivery.reason}`
          : `${delivery.duplicate ? "already delivered" : delivery.held ? "kept while the workspace may not spend" : "delivered"} to conversation ${delivery.conversationId}`,
    };
  }

  /**
   * A voice note a person recorded in the app (`POST /api/voice-notes`): transcribed, kept on the workspace's computer,
   * and admitted as the person's message in a bot's conversation.
   */
  async voiceNote(conversationId: number, note: RecordedNote): Promise<VoiceNoteResult> {
    this.#refuseErased();
    const conversation = await this.#sessionConversation(conversationId as ConversationId);
    if (conversation === undefined) return { ok: false, error: "No such conversation" };
    await this.#arm({ ...this.#harness.wake(), active: true });
    const result = await admitVoiceNote(
      {
        harness: this.#harness,
        conversation,
        computer: this.#sandboxes(computerId(this.ctx.id.toString())),
        transcribe: this.env.AI === undefined ? undefined : whisperTranscriber(this.env.AI),
      },
      note,
      BACKGROUND_CONTEXT,
    );
    // A new note (a replay brings no text): a chat it starts is named after its words, as a typed first message
    // names it, and it closes the conversation's open approval cards as a typed message does.
    if (result.ok && result.text !== undefined) {
      await this.#listPrompt(conversation.id, result.text);
      await dismissApprovals(this.#harness, conversation.id, note.author, BACKGROUND_CONTEXT);
    }
    return result;
  }

  /**
   * A demonstration a person recorded in the workspace's browser (src/teach.ts): admitted as their message in a bot's
   * conversation, the main one when they name none, with its files on the workspace's computer.
   */
  async demonstrated(
    conversationId: number | undefined,
    input: DemonstrationInput,
  ): Promise<DemonstrationResult> {
    this.#refuseErased();
    const conversation = await this.#sessionConversation(
      (conversationId ?? ROOT_CONVERSATION_ID) as ConversationId,
    );
    if (conversation === undefined) return { ok: false, error: "No such conversation" };
    await this.#arm({ ...this.#harness.wake(), active: true });
    const result = await admitDemonstration(
      {
        harness: this.#harness,
        conversation,
        computer: this.#sandboxes(computerId(this.ctx.id.toString())),
      },
      input,
      BACKGROUND_CONTEXT,
    );
    if (result.ok) {
      // A new demonstration (a replay brings no text): a chat it starts is named after the person's message, as a typed
      // first message names it.
      if (result.text !== undefined) await this.#listPrompt(conversation.id, result.text);
      await dismissApprovals(this.#harness, conversation.id, input.author, BACKGROUND_CONTEXT);
    }
    return result;
  }

  /**
   * Asks for a conversation's rows to be removed by the next open of the session, when nothing is running to
   * interrupt. The removal itself is Durable SQLite maintenance; this only records the request and wakes the object.
   */
  async #queueDeletion(
    id: ConversationId,
    options: { readonly fromApp?: true } = {},
  ): Promise<void> {
    const entry: PendingDeletion = options.fromApp === true ? { id, fromApp: true } : id;
    await this.ctx.storage.transaction(async (tx) => {
      const waiting = (await tx.get<PendingDeletion[]>(CONVERSATION_DELETIONS)) ?? [];
      if (!waiting.some((each) => (typeof each === "number" ? each : each.id) === id))
        await tx.put(CONVERSATION_DELETIONS, [...waiting, entry]);
    });
    if (options.fromApp === true) this.#deleting.add(id);
    this.#pendingDeletion = true;
    await this.#arm(this.#harness.wake());
    await this.#closeScreen(id);
  }

  /** Closes a conversation's screen on the workspace's browser, as the conversation closes or is deleted. */
  async #closeScreen(id: ConversationId): Promise<void> {
    try {
      // Through the workspace's reach: a deleted workspace's erasure resets the browser, screens and all, itself.
      await this.#reach.wrap(browserPort(this.env.BROWSER, this.ctx.id.toString())).close(id);
    } catch (error) {
      // A screen left open is a window nobody drives, closed with Chrome; the conversation's close stands.
      reportError("Closing a conversation's browser screen failed", error);
    }
  }

  /** Every entry point of a deleted workspace refuses: nothing it is asked reads or writes anything again. */
  #refuseErased(): void {
    if (this.#erased || this.#deletionBegun) throw new Error(ERASED);
  }

  /**
   * Erases this workspace and everything it holds, for the directory that deleted it (`SessionIndex.deleteWorkspace`),
   * as Grok Bot's deletion erases a bot's conversations, memory, routines and attachments and the templates it shared
   * (https://docs.x.ai/grok-bot/bots#delete-a-bot), and an account's its computers and connected apps
   * (https://docs.x.ai/grok-bot/faq#how-do-i-delete-my-grok-bot-account).
   *
   * First, with no other event in between, the work stops, every socket closes, and what the workspace holds outside
   * that only its storage names is recorded (`ERASURE`): from then on the session opens nothing. Then the computer,
   * the browser's saved profile, the subagents' sandboxes, the shared templates, the email address and the
   * workspace's own index go, and its storage last: chats, memory, routines, triggers and their keys, pages and their
   * share links, connected apps and their sealed secrets, settings. Each step may run again, so a request that failed
   * is finished by the next one. Only a workspace a person created, or a retired shared instance's, is erased; a
   * repository's refuses.
   */
  eraseWorkspace(): Promise<void> {
    if (this.#workspace === undefined && this.#retiredInstance === undefined)
      return Promise.reject(new Error("Only a workspace a person created can be deleted"));
    this.#erasure ??= this.#erase().finally(() => {
      this.#erasure = undefined;
    });
    return this.#erasure;
  }

  /** An operator can erase the served repository's workspace and reopen it with its deployment defaults. */
  resetRepository(repository: string, id: string): Promise<boolean> {
    const name = this.ctx.id.name;
    if (name === undefined || name !== repoSessionName(repository)) return Promise.resolve(false);
    const running = this.#repositoryReset;
    if (running !== undefined) return running.id === id ? running.pending : Promise.resolve(false);
    const pending = this.#resetRepository(name, id).finally(() => {
      this.#repositoryReset = undefined;
    });
    this.#repositoryReset = { id, pending };
    return pending;
  }

  async #resetRepository(name: string, id: string): Promise<boolean> {
    const erasure = await this.ctx.storage.get<Erasure>(ERASURE);
    if (erasure !== undefined && erasure.resetId !== id) return false;
    if (erasure === undefined && (await this.#index.repositoryResetCompleted(name, id)))
      return true;
    if (this.#reopenAfterReset) return false;
    await this.#erase(id);
    return true;
  }

  async #erase(resetId?: string): Promise<void> {
    let erasure = await this.ctx.storage.get<Erasure>(ERASURE);
    if (erasure === undefined) {
      // Erased before, by this object or before it opened: nothing is left.
      if (this.#erased) return;
      // A failure here resets the object, which opens again as it was and is erased by the next request.
      erasure = await this.ctx.blockConcurrencyWhile(() => this.#stopForErasure(resetId));
    }
    // What other people reach goes first, so a release below that fails leaves none of it: a template's link stops
    // working (a bot someone imported from it is their own copy and stays theirs), and mail to the address is refused,
    // as to one that never existed.
    const name = this.ctx.id.name ?? "";
    const templates = templateStore(this.env);
    for (const code of erasure.templates) await templates.delete(code);
    await deleteTemplatesFrom(this.env, name);
    await sessionIndex(this.env).forgetEmailAddress(name);
    if (resetId === undefined) await this.#index.erase();
    // A call to the computer or the browser under way when the work stopped settles before they are released.
    await this.#reach.settled();
    const key = this.ctx.id.toString();
    const sandboxes = this.#sandboxProvider();
    for (const { id, kind } of erasure.sandboxes)
      if (kind === "linux") await this.#destroyLinuxSandbox(id, ERASED);
      else await sandboxes(id).destroy(ERASED);
    await sandboxes(computerId(key)).destroy(ERASED);
    // The browser stops without saving, and its saved profile goes: sign-ins, cookies, a demonstration it kept.
    await this.env.BROWSER.getByName(computerId(key)).reset();
    // Write the receipt first. A retry still finishes a reset whose erasure record survived.
    if (resetId !== undefined) await this.#index.completeRepositoryReset(name, resetId);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (resetId !== undefined) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      this.#reopenAfterReset = true;
    }
  }

  /**
   * Closes every socket a device token opened, once that device is revoked (src/device-routes.ts): the token no longer
   * signs in, so the app's reconnection is refused. Answers how many it closed.
   */
  closeDevice(id: string): number {
    const sockets = this.ctx.getWebSockets(deviceTag(id));
    for (const socket of sockets) {
      try {
        socket.close(1008, DEVICE_SIGNED_OUT);
      } catch {
        // A socket that closed on its own needs nothing.
      }
    }
    return sockets.length;
  }

  /** Stops everything the open session runs, closes its sockets, and records what is left outside it. */
  async #stopForErasure(resetId?: string): Promise<Erasure> {
    this.#erased = true;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        // Older web clients discard their retry queue on a terminal protocol close.
        if (resetId === undefined) socket.close(1000, ERASED);
        else socket.close(1002, REPOSITORY_RESET_CLOSE);
      } catch {
        // A socket that closed on its own needs nothing.
      }
    }
    const erasure = {
      ...(await this.#heldOutside()),
      ...(resetId === undefined ? {} : { resetId }),
    };
    await this.#activity.stop();
    for (const view of this.#views.values()) await view.stop();
    this.#views.clear();
    // Every running task is signalled and waited for; nothing it does after commits.
    await this.#harness.close(BACKGROUND_CONTEXT);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.put(ERASURE, erasure);
    return erasure;
  }

  /**
   * What the workspace holds outside its storage that only its storage names: the sandboxes its subagents ran in and the
   * Linux sandboxes the stored work items name (the shared computer is found by its name), and the templates its bots
   * shared, which the store may not know came from here when they were shared before it recorded a template's source.
   */
  async #heldOutside(): Promise<Erasure> {
    const conversations = await this.#harness.commit(async (tx) => {
      const ids: ConversationId[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        ids.push(...page.items.map(({ id }) => id));
        cursor = page.next;
      } while (cursor !== undefined);
      return ids;
    }, BACKGROUND_CONTEXT);
    const sandboxes = new Map<string, SandboxKind>();
    const templates = new Set<string>();
    for (const id of conversations) {
      const assignment = await this.#harness.snapshot(SandboxAssignment, id, BACKGROUND_CONTEXT);
      if (assignment?.id !== undefined && assignment.shared !== true)
        sandboxes.set(assignment.id, assignment.kind ?? "nimbus");
      const shared = (await this.#harness.snapshot(PersonChat, id, BACKGROUND_CONTEXT))?.shared;
      if (shared !== undefined) templates.add(shared);
    }
    // A work item's sandbox whose conversation is gone is named by the work-item document alone, until the open's pass
    // has destroyed every one: then nothing of the retired Linux service is needed to erase the workspace.
    if ((await this.ctx.storage.get<boolean>(LINUX_SANDBOXES_ERASED)) !== true)
      for (const id of this.#workItemLinux) if (!sandboxes.has(id)) sandboxes.set(id, "linux");
    return {
      sandboxes: [...sandboxes].map(([id, kind]) => ({ id, kind })),
      templates: [...templates],
    };
  }

  override async alarm(): Promise<void> {
    if (this.#reopenAfterReset) this.ctx.abort("Reopen the reset repository workspace");
    if (this.#erased || this.#deletionBegun) return;
    if (this.#pendingDeletion && !this.#harness.wake().active) {
      // Raw conversation removal runs only before opening a Harness. Do not interrupt unrelated running work.
      await this.ctx.blockConcurrencyWhile(async () => {
        if (this.#harness.wake().active) return;
        await this.ctx.storage.setAlarm(Date.now() + 1_000);
        this.ctx.abort("Apply requested conversation deletions while idle");
      });
    }
    // Armed before `resume()` can start work, as on open.
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
    // The session's supervisor keeps its own schedule: an alarm carries the sleep it left, and one that is missing —
    // a fault took it, or nothing was armed — starts again here rather than going quiet.
    await this.#supervise();
    // Alarms are at-least-once, and `onWake` repeats no unchanged wake: an early or spurious alarm would otherwise
    // leave the heartbeat armed with nothing to do. `wake()` already counts the work `resume()` made runnable.
    await this.#arm(this.#harness.wake());
  }

  override async webSocketMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    if (this.#erased || this.#deletionBegun) {
      socket.close(1000, ERASED);
      return;
    }
    try {
      await this.#connectionOperations.run(socket, () => this.#processMessage(socket, message));
    } catch (error) {
      reportError("Session WebSocket message failed", error);
    }
  }

  async #processMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    if (typeof message !== "string") {
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_message", message: "Binary messages are not supported" },
      });
      socket.close(1002, "Binary protocol frame");
      return;
    }

    if (message.length > MAX_CLIENT_FRAME_CHARACTERS) {
      this.#send(socket, {
        type: "error",
        error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
      });
      socket.close(1009, "Command frame too large");
      return;
    }

    let command: ClientCommand;
    try {
      command = parseClientCommand(message);
    } catch (error) {
      if (!(error instanceof InvalidClientCommand)) throw error;
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_command", message: error.message },
      });
      socket.close(1002, "Invalid command frame");
      return;
    }

    try {
      await this.#handleCommand(socket, command);
    } catch (error) {
      reportError("Session command failed", error, { command: command.type });
      if (command.type === "presence.typing" || command.type === "client.report") return;
      this.#send(socket, {
        type: "command.result",
        command: command.type,
        requestId: command.requestId,
        ok: false,
        error: {
          code: "command_failed",
          message: error instanceof Error ? error.message : "Command failed",
        },
      });
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      await this.#connectionOperations.run(socket, async () => {
        this.#setTyping(socket, false);
        await this.#stopView(socket);
      });
    } catch (error) {
      reportError("Session WebSocket close failed", error);
    } finally {
      reciprocateClose(socket, code, reason);
    }
  }

  override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    try {
      await this.#connectionOperations.run(socket, async () => {
        reportError("Session WebSocket failed", error);
        this.#setTyping(socket, false);
        await this.#stopView(socket);
      });
    } catch (handlerError) {
      reportError("Session WebSocket error cleanup failed", handlerError);
    }
  }

  async #connect(server: WebSocket, from?: EntryId): Promise<void> {
    const root = await this.#harness.root(BACKGROUND_CONTEXT);
    await this.#sendSessionSnapshot(server);
    await this.#watchConversation(server, root.id, { from });
  }

  async #handleCommand(socket: WebSocket, command: ClientCommand): Promise<void> {
    switch (command.type) {
      case "client.report":
        // The record of a failure the Worker cannot see: it goes to the log, with who was there.
        console.error(
          JSON.stringify({
            message: "Client reported a failure",
            kind: command.kind,
            report: command.message,
            detail: command.detail,
            build: command.build,
            route: command.route,
            username: connectionState(socket)?.username ?? "",
          }),
        );
        return;
      case "presence.typing":
        if (connectionState(socket)?.watching?.conversationId === command.conversationId) {
          this.#setTyping(socket, command.typing);
        }
        return;
      case "conversation.open":
        await this.#requireConversation(command.conversationId as ConversationId);
        await this.#watchConversation(socket, command.conversationId as ConversationId, {
          from: command.fromEntryId as EntryId | undefined,
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      case "conversation.create": {
        // A bot of the person's own: no task, its own transcript, and the name and picture they gave it.
        // With members it is a group chat of those bots instead, each of which must be a bot of this workspace.
        // The snapshot goes out before the answer, so a client that opens the new bot finds it listed.
        if (command.members !== undefined) {
          const bots = new Set(
            (await listBots(this.#harness, BACKGROUND_CONTEXT)).map(({ id }) => id),
          );
          const stranger = command.members.find((id) => !bots.has(id as ConversationId));
          if (stranger !== undefined) {
            this.#send(socket, {
              type: "command.result",
              command: command.type,
              requestId: command.requestId,
              ok: false,
              error: {
                code: "refused",
                message: `Conversation ${stranger} is not a bot of this workspace.`,
              },
            });
            return;
          }
        }
        const chat = await this.#harness.commit(
          (tx) =>
            createChat(tx, {
              ...(command.name === undefined ? {} : { name: command.name }),
              ...(command.picture === undefined ? {} : { picture: command.picture }),
              ...(command.members === undefined
                ? {}
                : { members: command.members as ConversationId[] }),
            }),
          BACKGROUND_CONTEXT,
        );
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: chat.id,
        });
        return;
      }
      case "conversation.manage": {
        await this.#manageChat(
          socket,
          command.requestId,
          command.conversationId as ConversationId,
          command.action,
        );
        return;
      }
      case "conversation.entries": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const page = await conversation.entries(
          {
            ...(command.minEntryId === undefined
              ? {}
              : { minEntryId: command.minEntryId as EntryId }),
            ...(command.maxEntryId === undefined
              ? {}
              : { maxEntryId: command.maxEntryId as EntryId }),
            order: command.order,
          },
          command.limit,
          undefined,
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          page: { items: page.items, ...(page.next === undefined ? {} : { next: page.next }) },
        });
        return;
      }
      case "session.search": {
        // The same search the agent's `search_conversations` tool runs, asked for by a person.
        const found = await searchConversations(this.#harness, command.term, BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          matches: found.matches,
          ...(found.truncated ? { truncated: true } : {}),
        });
        return;
      }
      case "fork.submit": {
        // A message of any of the session's conversations forks into a conversation of its own.
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const connection = connectionState(socket);
        await this.#arm({ ...this.#harness.wake(), active: true });
        const forked = await forkFromApp(
          this.#harness,
          {
            conversationId: conversation.id,
            entryId: command.entryId as EntryId,
            direction: command.direction,
            by: connection?.username ?? "Guest",
          },
          BACKGROUND_CONTEXT,
        );
        await this.#arm({ ...this.#harness.wake(), active: true });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: forked.conversationId,
        });
        return;
      }
      case "schedule.test": {
        const outcome = await this.#harness.commit(
          (tx) => testInstruction(tx, command.scheduleId, Date.now()),
          BACKGROUND_CONTEXT,
        );
        if (outcome === "missing") throw new InvalidClientCommand("This routine is no longer here");
        if (outcome === "already")
          throw new InvalidClientCommand("A test of this routine is already running");
        await this.#arm({ ...this.#harness.wake(), active: true });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "schedule.cancel":
      case "schedule.pause":
      case "schedule.resume": {
        // A person's cancel from Activity, the same stop the agent's cancel_schedule makes: the delivery's task ends
        // through its abort protocol, and the list a person sees loses the row as that commit publishes. A pause and a
        // resume are the agent's own too, each one commit, and the row's mark follows the paused document.
        if (command.type === "schedule.cancel") {
          await cancelInstruction(this.#harness, command.scheduleId, BACKGROUND_CONTEXT);
        } else if (command.type === "schedule.pause") {
          await this.#harness.commit(
            (tx) => pauseInstruction(tx, command.scheduleId),
            BACKGROUND_CONTEXT,
          );
        } else {
          const now = Date.now();
          await this.#harness.commit(
            (tx) => resumeInstruction(tx, command.scheduleId, now),
            BACKGROUND_CONTEXT,
          );
          await this.#arm({ ...this.#harness.wake(), active: true });
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "library.manage": {
        // A person's own decision: only the app shares an item, and the item's bot is never asked.
        await this.#manageLibrary(command.itemId, command.action);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "library.grant": {
        // The socket is the person's signed-in connection, on a native app too, where a frame of /api/pages/<id>
        // would carry neither a device token nor an Access cookie: the grant it answers opens the page by itself.
        const grant = await this.pageGrant(command.itemId);
        this.#send(
          socket,
          grant === undefined
            ? {
                type: "command.result",
                command: command.type,
                requestId: command.requestId,
                ok: false,
                error: { code: "not_found", message: `The Library has no item ${command.itemId}` },
              }
            : {
                type: "command.result",
                command: command.type,
                requestId: command.requestId,
                ok: true,
                grant,
              },
        );
        return;
      }
      case "draft.save": {
        // What the person is writing, kept where a reload or their other device finds it. It is the person's own
        // document, so nobody else's snapshot carries it; nothing is broadcast, because only they can see it.
        const person = connectionState(socket)?.draftPrincipal;
        if (person === undefined) throw new Error("Sign in as a person to save a private draft");
        await this.#harness.commit(
          (tx) => writeDraft(tx, person, command.draft),
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "approval.decide": {
        // A person's answer to a parked call. A signal checks nothing about who sends it, so the session does: only a
        // verified person answers, and the commit that delivers it is the one that saves an Always allow rule.
        // The admin token is a service, not a person: only someone signed in (Access or a person's device token) answers.
        const connection = connectionState(socket);
        if (connection?.draftPrincipal === undefined || connection.identity === undefined)
          throw new Error("Sign in as a person to answer an approval");
        const by = connection.username || connection.identity;
        // Arm before the signal: the parked call can run as soon as it is stored.
        await this.#arm({ ...this.#harness.wake(), active: true });
        const result = await this.#harness.commit(
          (tx) =>
            decideApproval(tx, {
              taskId: command.taskId as TaskId,
              decision: command.decision,
              by,
              ...(command.body === undefined ? {} : { body: command.body }),
              now: Date.now(),
            }),
          BACKGROUND_CONTEXT,
        );
        this.#harness.resume();
        // A second answer, from another device or a retry, finds the first one: it landed, and the person is told so.
        if (result === "delivered" || result === "duplicate") {
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
          });
          return;
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: false,
          error: {
            code: result,
            message:
              result === "invalid"
                ? "This card does not offer that answer."
                : "This request is no longer waiting: it expired, or the work moved on.",
          },
        });
        return;
      }
      case "approval.rules": {
        // The rules a person reads and edits from the app. Only a verified person changes them, and a change that lets
        // more run without asking waits for their confirmation, as the chat tool's call of it waits at the gate.
        const connection = connectionState(socket);
        if (connection?.draftPrincipal === undefined || connection.identity === undefined)
          throw new Error("Sign in as a person to read or change the approval rules");
        const { change } = command;
        const refuse = (code: string, message: string): void =>
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: false,
            error: { code, message },
          });
        if (change !== undefined && loosensRules(change) && command.confirmed !== true) {
          refuse("confirm", "This lets more run without asking: confirm it first.");
          return;
        }
        const by = connection.username || connection.identity;
        const outcome = await this.#harness.commit(async (tx) => {
          const state = await tx.doc(ApprovalRules);
          const refused =
            change === undefined ? undefined : changeRules(state, change, Date.now(), by);
          return { refused, rules: rulesSummary(state) };
        }, BACKGROUND_CONTEXT);
        if (outcome.refused !== undefined) {
          refuse("refused", outcome.refused);
          return;
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          rules: outcome.rules,
        });
        return;
      }
      case "draft.clear": {
        const person = connectionState(socket)?.draftPrincipal;
        if (person === undefined) throw new Error("Sign in as a person to clear a private draft");
        await this.#harness.commit(
          (tx) => clearDraft(tx, person, command.conversationId),
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }
      case "prompt.submit": {
        this.#setTyping(socket, false);
        if (command.page !== undefined) {
          await this.#submitPageMessage(socket, { ...command, page: command.page });
          return;
        }
        // Refused before the session list hears of it: a prompt to a chat the session does not hold names nothing.
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const connection = connectionState(socket);
        // A closed conversation is history: a subagent's that stopped, or one a retired work item ran in. Its transcript
        // stays readable, and a message there is refused rather than waking what it ran.
        const assignment = await this.#harness.snapshot(
          SandboxAssignment,
          conversation.id,
          BACKGROUND_CONTEXT,
        );
        if (assignment?.historical === true) {
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: false,
            error: {
              code: "historical",
              message:
                "This conversation is historical. Write in the main chat or a chat of your own.",
            },
          });
          return;
        }
        // A group chat runs no agent of its own: the message is recorded there as the person's and handed to each bot
        // of the group, which answers in the group in its own name.
        const group = await readGroup(this.#harness, conversation.id, BACKGROUND_CONTEXT);
        if (group !== undefined) {
          // A bot reads a group's messages as words: an image would reach none of them, so it is refused, not dropped.
          if ((command.images?.length ?? 0) > 0) {
            this.#send(socket, {
              type: "command.result",
              command: command.type,
              requestId: command.requestId,
              ok: false,
              error: {
                code: "refused",
                message:
                  "A group chat takes words only: send the image to one bot in its own chat.",
              },
            });
            return;
          }
          await this.#listPrompt(conversation.id, command.content);
          await this.#arm({ ...this.#harness.wake(), active: true });
          await sayInGroup(
            this.#harness,
            group,
            {
              author: connection?.username ?? "Guest",
              text: command.content,
              requestId: command.requestId,
            },
            BACKGROUND_CONTEXT,
          );
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            conversationId: conversation.id,
          });
          return;
        }
        await this.#listPrompt(conversation.id, command.content);
        // Arm before admitting work: `onWake` runs after the commit, so an instance that dies in between is
        // still woken. An early alarm is harmless; a missing one strands the turn.
        await this.#arm({ ...this.#harness.wake(), active: true });
        // A new message instead of an answer closes the conversation's open cards, as Grok Bot's do: the run that waits
        // on them goes on, and reads this message next instead of waiting behind a question nobody is answering. A
        // replay of a message the session already took (a reconnect resending it) is no new message: the cards its own
        // run raised stay open.
        const replayed = await this.#harness.commit(
          async (tx) =>
            (await tx.submissionByRequest(conversation.id, command.requestId)) !== undefined,
          BACKGROUND_CONTEXT,
        );
        if (!replayed)
          await dismissApprovals(
            this.#harness,
            conversation.id,
            connection?.username ?? "Guest",
            BACKGROUND_CONTEXT,
          );
        const submissionId = await admitPrompt(
          this.#harness,
          conversation,
          {
            content: promptContent(
              attributedPrompt(connection?.username ?? "Guest", command.content),
              command.images,
            ),
            requestId: command.requestId,
          },
          connection?.identity,
          BACKGROUND_CONTEXT,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          submissionId,
        });
        return;
      }
    }
  }

  /**
   * The person sent what an embedded page proposed: it goes to the bot that made the page, marked as from the page, and
   * counts as nothing the person said, so it closes none of the bot's open cards (src/pages.ts, `admitPageMessage`). A
   * page that is gone or no longer embedded, or whose bot is gone or historical, takes no message.
   */
  async #submitPageMessage(
    socket: WebSocket,
    command: { readonly requestId: string; readonly content: string; readonly page: string },
  ): Promise<void> {
    const item = embeddedPage(
      await this.#harness.snapshot(Library, BACKGROUND_CONTEXT),
      command.page,
    );
    const conversation =
      item === undefined
        ? undefined
        : await this.#sessionConversation(item.conversationId as ConversationId);
    const historical =
      conversation !== undefined &&
      (await this.#harness.snapshot(SandboxAssignment, conversation.id, BACKGROUND_CONTEXT))
        ?.historical === true;
    if (item === undefined || conversation === undefined || historical) {
      this.#send(socket, {
        type: "command.result",
        command: "prompt.submit",
        requestId: command.requestId,
        ok: false,
        error: { code: "refused", message: "This page can no longer send its bot a message." },
      });
      return;
    }
    // Armed before the work is admitted, as a person's own message is.
    await this.#arm({ ...this.#harness.wake(), active: true });
    const submissionId = await admitPageMessage(
      this.#harness,
      conversation,
      item,
      {
        author: connectionState(socket)?.username ?? "Guest",
        text: command.content,
        requestId: command.requestId,
      },
      BACKGROUND_CONTEXT,
    );
    this.#send(socket, {
      type: "command.result",
      command: "prompt.submit",
      requestId: command.requestId,
      ok: true,
      conversationId: conversation.id,
      submissionId,
    });
  }

  /**
   * A person manages a chat they started: the name it shows, the two attributes of its row in the list, or its
   * removal. Only a chat of their own answers — the main chat, a retired work item's conversation, a subagent's conversation
   * and a fork all belong to something else, and none of the four verbs reaches them. A rename, an archive and a pin
   * change only this document; a delete stops what runs for the chat and asks for its rows to go.
   */
  async #manageChat(
    socket: WebSocket,
    requestId: string,
    id: ConversationId,
    action: ChatManageAction,
  ): Promise<void> {
    const answer = (ok: boolean, message = ""): void => {
      this.#send(
        socket,
        ok
          ? { type: "command.result", command: "conversation.manage", requestId, ok: true }
          : {
              type: "command.result",
              command: "conversation.manage",
              requestId,
              ok: false,
              error: { code: "refused", message },
            },
      );
    };
    const refuse = (message: string): void => answer(false, message);
    if (id === ROOT_CONVERSATION_ID) {
      refuse("The main chat cannot be renamed, archived, pinned or deleted.");
      return;
    }
    if (this.#deleting.has(id)) {
      refuse("This chat is being deleted.");
      return;
    }
    const record = await this.#harness.commit((tx) => tx.conversation(id), BACKGROUND_CONTEXT);
    // A chat of the person's own is an ownerless conversation this document marks as theirs. Everything else — a work
    // item's worker, a subagent, a fork, a search — is owned by the task that runs it, and stays out of reach.
    if (
      record === undefined ||
      record.owner !== undefined ||
      record.parent !== undefined ||
      !(await isChat(this.#harness, id, BACKGROUND_CONTEXT))
    ) {
      refuse("Only a chat you started in this session can be managed.");
      return;
    }
    if (action.kind !== "delete") {
      const released = await this.#harness.commit(async (tx) => {
        applyChatChange(await tx.doc(PersonChat, id), action, Date.now());
        return this.#workspace !== undefined && action.kind === "archive" && action.archived
          ? await releasePrimaryBot(tx, id)
          : false;
      }, BACKGROUND_CONTEXT);
      if (released) await this.#broadcastSessionSnapshot();
      answer(true);
      return;
    }
    // Deletion is permanent, so it is refused where it cannot be done rather than promised: a conversation forked
    // from this chat reads the history it would take away.
    const fork = await this.#forkedFrom(id);
    if (fork !== undefined) {
      refuse(
        `A conversation forked from this chat (chat ${fork}) keeps reading its history, so this chat cannot be removed.`,
      );
      return;
    }
    // Everything still running for the chat stops first: its own turn and queued messages, then the subagents it
    // started. What a person asked for in a chat does not outlive the chat. A bot's deletion erases its routines and
    // its memory too (https://docs.x.ai/grok-bot/bots#delete-a-bot): its routines stop now, so none is delivered while
    // its rows wait for the restart, and the shared facts it saved leave the workspace's document. Its own memory is a
    // document of its conversation, and goes with the conversation's rows.
    const { children, routines } = await this.#harness.commit(async (tx) => {
      await forgetSharedNotesOf(tx, id);
      if (this.#workspace !== undefined) await releasePrimaryBot(tx, id);
      return {
        children: await stopRunningSubagents(tx, id),
        routines: await liveDeliveries(tx, id, true),
      };
    }, BACKGROUND_CONTEXT);
    for (const routine of routines) {
      if (!routine.cancelled) await stopDelivery(this.#harness, routine, BACKGROUND_CONTEXT);
    }
    // A bot shared as a template takes the template with it, so its link stops working, as Grok Bot's deletion does.
    const shared = (await this.#harness.snapshot(PersonChat, id, BACKGROUND_CONTEXT))?.shared;
    if (shared !== undefined) await templateStore(this.env).delete(shared);
    await (await this.#harness.conversation(id, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
    for (const child of children)
      await (
        await this.#harness.conversation(child, BACKGROUND_CONTEXT)
      )?.abort(BACKGROUND_CONTEXT);
    await this.#queueDeletion(id, { fromApp: true });
    // The row goes at once: its transcript is unreachable from here on, and the restart that removes it from storage
    // comes as soon as nothing else is running.
    await this.#broadcastSessionSnapshot();
    answer(true);
    return;
  }

  /** A conversation that was forked from `id`: what a chat's removal cannot take with it. */
  async #forkedFrom(id: ConversationId): Promise<number | undefined> {
    return this.#harness.commit(async (tx) => {
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        for (const record of page.items) if (record.parent?.conversationId === id) return record.id;
        cursor = page.next;
      } while (cursor !== undefined);
      return undefined;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Keeps the session list current: this session was used now, and its first request gives it its title. The first
   * message in a chat a person started names that chat.
   */
  async #listPrompt(conversationId: ConversationId, content: string): Promise<void> {
    try {
      await this.#index.touch(REPO_SESSION_ID, Date.now());
      // Naming is its own task, so the prompt goes through and the model names the session after it.
      await this.#agent.sessionTitles.name(this.#harness, content, BACKGROUND_CONTEXT);
      if (conversationId !== ROOT_CONVERSATION_ID) {
        await this.#agent.personChats.name(
          this.#harness,
          conversationId,
          content,
          BACKGROUND_CONTEXT,
        );
      }
    } catch (error) {
      // The list is a convenience; a prompt goes through without it.
      reportError("Session list update failed", error);
    }
  }

  /**
   * One of the session's conversations (see `inSession` and `isChat`), or undefined for any other id: the main one, a
   * chat a person started, or one a task owns.
   */
  async #sessionConversation(id: ConversationId): Promise<Conversation | undefined> {
    // A chat a person removed is no longer part of the session, though its rows go a moment later: nothing opens it.
    if (this.#deleting.has(id)) return undefined;
    const record = await this.#harness.commit((tx) => tx.conversation(id), BACKGROUND_CONTEXT);
    if (record === undefined) return undefined;
    return inSession(record) || (await isChat(this.#harness, id, BACKGROUND_CONTEXT))
      ? await this.#harness.conversation(id, BACKGROUND_CONTEXT)
      : undefined;
  }

  /** One of the session's conversations; any other id is refused, as one that does not exist. */
  async #requireConversation(id: ConversationId): Promise<Conversation> {
    const conversation = await this.#sessionConversation(id);
    if (conversation === undefined) throw new Error(`Conversation ${id} does not exist`);
    return conversation;
  }

  async #sendSessionSnapshot(socket: WebSocket): Promise<void> {
    this.#send(socket, await this.#sessionSnapshotEvent(connectionState(socket)?.draftPrincipal));
  }

  /**
   * The snapshot everyone gets carries no draft: what a person is writing reaches them when they connect or reopen the
   * session, and their own saves answer themselves. A broadcast reads nobody's draft, so nobody waits on another's.
   */
  async #broadcastSessionSnapshot(): Promise<void> {
    this.#broadcast(await this.#sessionSnapshotEvent());
  }

  /**
   * Reads the instructions already waiting or running, the paused ones and their routines' recent runs, as an earlier
   * instance left them.
   */
  async #loadScheduled(): Promise<void> {
    const routines = new Map<string, ConversationId>();
    const note = (instruction: ScheduledInstruction): void => {
      routines.set(routineOf(instruction), instruction.conversationId);
    };
    await this.#harness.commit(async (tx) => {
      const paused = await pausedInstructions(tx);
      this.#scheduled.pause(paused);
      paused.forEach(note);
      for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanTasks(
            { kind: DeliverScheduledInstruction.definition.name, status },
            CONVERSATION_PAGE_SIZE,
            cursor,
          );
          for (const task of page.items) {
            this.#scheduled.track(task);
            note(task.input as ScheduledInstruction);
          }
          cursor = page.next;
        } while (cursor !== undefined);
      }
    }, BACKGROUND_CONTEXT);
    // One small document per routine: a bot holds 50 at most.
    for (const [routine, conversationId] of routines) {
      const history = await this.#harness.snapshot(
        RoutineRuns,
        conversationId,
        routine,
        BACKGROUND_CONTEXT,
      );
      if (history !== undefined) this.#scheduled.runs(routine, history.runs);
    }
  }

  /** The graph with its tasks' conversations, after every graph tagged before it. */
  #tag(graph: TaskGraph): Promise<ActivityGraph> {
    const tagged = this.#tagging.then(() => this.#tagger.tag(graph));
    this.#tagging = tagged.catch(() => undefined);
    return tagged;
  }

  async #sessionSnapshotEvent(draftPrincipal?: string): Promise<ServerEvent> {
    const conversations = await this.#sessionSnapshot();
    const primaryBot = await this.primaryBot();
    const scheduled = this.#scheduled.list();
    const spend = this.#agent.spend.usage();
    const library = await this.#library();
    const forms = ((await this.#harness.snapshot(Vault, BACKGROUND_CONTEXT))?.forms ?? []).map(
      formSummary,
    );
    const override = await this.#settings();
    // One person's draft, for the snapshot that person receives: it is never part of a broadcast that everyone reads.
    const draft =
      draftPrincipal === undefined
        ? undefined
        : await readDraft(this.#harness, draftPrincipal, BACKGROUND_CONTEXT);
    return {
      type: "session.snapshot",
      session: {
        conversations,
        ...(primaryBot === ROOT_CONVERSATION_ID ? {} : { primaryBot }),
        ...(this.#repositoryResetId === undefined ? {} : { resetId: this.#repositoryResetId }),
        activity: await this.#tag(this.#activity.value),
        ...(scheduled.length === 0 ? {} : { scheduled }),
        // The week's spend, only while the workspace has a pool to measure it against: no pool takes no space.
        ...(spend.poolUsd === undefined ? {} : { spend }),
        ...(library.length === 0 ? {} : { library }),
        ...(forms.length === 0 ? {} : { forms }),
        // The settings in force, so the app says so wherever a person looks: their keys, who set them and since when.
        ...(override === undefined
          ? {}
          : {
              config: {
                keys: settingsKeysOf(override.text),
                by: override.by,
                at: override.at,
              },
            }),
        ...(this.env.VERSION.tag === undefined || this.env.VERSION.tag === ""
          ? {}
          : { version: this.env.VERSION.tag }),
        ...(draft === undefined ? {} : { draft }),
      },
    };
  }

  /** The workspace in the paths of its pages: `repo`, or `w-<id>` for a person's workspace. */
  get #pageScope(): string {
    return this.#workspace === undefined
      ? REPO_SESSION_ID
      : `${WORKSPACE_PAGE_PREFIX}${this.#workspace}`;
  }

  /** Where this session's own API is: `/api/`, or a person's workspace's. */
  get #apiBase(): string {
    return this.#workspace === undefined ? "/api/" : `/api/workspaces/${this.#workspace}/`;
  }

  /** The Library as the app lists it: newest first, each item with its bot's name and the paths that open it. */
  async #library(): Promise<LibraryItemSummary[]> {
    const items = (await this.#harness.snapshot(Library, BACKGROUND_CONTEXT))?.items ?? [];
    if (items.length === 0) return [];
    const bots = new Map(
      (await listBots(this.#harness, BACKGROUND_CONTEXT)).map((bot) => [
        bot.id as number,
        bot.name,
      ]),
    );
    const open = `${this.#apiBase}pages`;
    return items
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
      .map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        conversationId: item.conversationId,
        bot: bots.get(item.conversationId) ?? `Chat ${item.conversationId}`,
        at: item.at,
        updatedAt: item.updatedAt,
        open: `${open}/${item.id}`,
        ...(item.share === undefined ? {} : { shared: `/api/p/${this.#pageScope}/${item.share}/` }),
        ...(item.kind === "page" && item.embed === true ? { embed: true as const } : {}),
        version: item.version,
      }));
  }

  async #manageLibrary(id: string, action: LibraryAction): Promise<void> {
    const removed = await this.#harness.commit(async (tx) => {
      const library = await tx.doc(Library);
      const index = library.items.findIndex((item) => item.id === id);
      const item = library.items[index];
      if (item === undefined) throw new InvalidClientCommand(`The Library has no item ${id}`);
      if (action === "share") item.share ??= newShareToken();
      // A new share after this one gets a new token, so the link given out before stays dead.
      if (action === "unshare") delete item.share;
      if (action === "remove") library.items.splice(index, 1);
      return action === "remove";
    }, BACKGROUND_CONTEXT);
    if (removed) await this.#pages.prune(id);
  }

  /**
   * The path a signed-in person opens an item at: a grant on the public pages path, good for a few hours, so the
   * page's own files load without the app's credentials. The caller has checked the person's sign-in.
   */
  async pageGrant(id: string): Promise<string | undefined> {
    this.#refuseErased();
    const library = await this.#harness.snapshot(Library, BACKGROUND_CONTEXT);
    if (library === undefined || library.key === "") return undefined;
    if (!library.items.some((item) => item.id === id)) return undefined;
    return `/api/p/${this.#pageScope}/${await signGrant(library.key, id, Date.now())}/`;
  }

  /** One file of the item a share token or a grant opens, or `undefined` for a link that opens nothing. */
  async pageFile(
    capability: string,
    rest: string,
  ): Promise<
    | {
        readonly kind: LibraryKind;
        readonly title: string;
        readonly path: string;
        readonly type: string;
        readonly bytes: Uint8Array;
      }
    | undefined
  > {
    this.#refuseErased();
    const library = await this.#harness.snapshot(Library, BACKGROUND_CONTEXT);
    const item: LibraryItem | undefined = await resolveCapability(library, capability, Date.now());
    if (item === undefined) return undefined;
    const path = snapshotPath(rest, item.entry);
    if (path === undefined) return undefined;
    const file = await this.#pages.get(item.id, item.version, path);
    return file === undefined ? undefined : { kind: item.kind, title: item.title, ...file };
  }

  async #sessionSnapshot(): Promise<readonly ConversationSummary[]> {
    const { all: records, forkTitles } = await this.#harness.commit(async (tx) => {
      const all: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        all.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      const forks = (await tx.doc(MadeForks)).forks;
      const forkTitles = Object.fromEntries(
        Object.entries(forks).map(([id, fork]) => [id, fork.title]),
      );
      return { all, forkTitles };
    }, BACKGROUND_CONTEXT);
    const conversations: ConversationSummary[] = [];
    for (const record of records) {
      // A chat a person started is the session's as well, which its record cannot say: its document does. The document
      // is read, never drafted: a draft would write an empty one on a conversation that is no chat.
      if (this.#deleting.has(record.id)) continue;
      const chat = await this.#harness.snapshot(PersonChat, record.id, BACKGROUND_CONTEXT);
      if (!inSession(record) && chat?.chat !== true) continue;
      const summary = conversationSummary(
        record,
        chat?.chat === true
          ? chatSummary(chat, record.id)
          : { title: forkTitles[String(record.id)] },
      );
      // A row shows the last thing its bot said: Main, a person's chat or group, and a fork. A subagent's has no row.
      const shown =
        record.id === ROOT_CONVERSATION_ID ||
        chat?.chat === true ||
        forkTitles[String(record.id)] !== undefined;
      const said = shown ? await this.#lastSaid(record.id) : "";
      conversations.push(said === "" ? summary : { ...summary, said });
    }
    return conversations;
  }

  /**
   * Sends a row the last thing its bot said, as the row it is: every attribute it lists with, and the line. A row change
   * is the frame every client takes (`conversation.created`), whatever version it runs. A conversation no row shows, a
   * subagent's, sends nothing.
   */
  async #sayInRow(conversationId: ConversationId): Promise<void> {
    if (this.#deleting.has(conversationId)) return;
    const { record, forkTitle } = await this.#harness.commit(
      async (tx) => ({
        record: await tx.conversation(conversationId),
        forkTitle: (await tx.doc(MadeForks)).forks[String(conversationId)]?.title,
      }),
      BACKGROUND_CONTEXT,
    );
    if (record === undefined) return;
    const chat = await this.#harness.snapshot(PersonChat, conversationId, BACKGROUND_CONTEXT);
    const row: RowAttributes | undefined =
      chat?.chat === true
        ? chatSummary(chat, conversationId)
        : conversationId === ROOT_CONVERSATION_ID
          ? {}
          : forkTitle === undefined
            ? undefined
            : { title: forkTitle };
    if (row === undefined) return;
    const said = await this.#lastSaid(conversationId);
    if (said === "") return;
    this.#broadcast({
      type: "conversation.created",
      conversation: { ...conversationSummary(record, row), said },
    });
  }

  /**
   * The last thing a conversation's bot said in its own chat, as its row shows it, from the newest entries back; ""
   * for nothing (src/said.ts).
   */
  async #lastSaid(conversationId: ConversationId): Promise<string> {
    return this.#harness.commit(async (tx) => {
      let page: Page<EntryRecord, Cursor> | undefined;
      let index = 0;
      let read = 0;
      return lastSaidBack(async () => {
        if (page === undefined || index === page.items.length) {
          if (read >= SAID_SCAN_LIMIT || (page !== undefined && page.next === undefined))
            return undefined;
          page = await tx.scanEntries(
            { conversationId, order: "descending" },
            SAID_PAGE_SIZE,
            page?.next,
          );
          index = 0;
          read += page.items.length;
          if (page.items.length === 0) return undefined;
        }
        return page.items[index++];
      });
    }, BACKGROUND_CONTEXT);
  }

  async #watchConversation(
    socket: WebSocket,
    conversationId: ConversationId,
    {
      typing = false,
      from,
    }: { readonly typing?: boolean; readonly from?: EntryId | undefined } = {},
  ): Promise<void> {
    this.#setTyping(socket, false);
    await this.#stopView(socket);
    const { watching: _watching, ...person } = connectionState(socket) ?? { username: "Guest" };
    setConnectionState(socket, person);
    const conversation = await this.#requireConversation(conversationId);
    // A window over the transcript and the conversation's built-in documents: the run, the streamed answer, tool
    // progress, the queue, the agent, and usage. The client pages older entries with `conversation.entries`.
    const view = await conversation.watch(
      BACKGROUND_CONTEXT,
      from === undefined ? undefined : { from },
    );
    this.#views.set(socket, view);
    setConnectionState(socket, {
      ...person,
      watching: { conversationId, typing },
    });
    this.#send(socket, { type: "conversation.view", conversationId, view: view.value });
    view.start(async (call) => {
      if (this.#views.get(socket) !== view || call.kind !== "value") return;
      this.#send(socket, { type: "conversation.ops", conversationId, ops: call.ops });
    });
    void view.closed.finally(() => {
      if (this.#views.get(socket) === view) this.#views.delete(socket);
    });
    this.#broadcastTyping(conversationId);
  }

  async #stopView(socket: WebSocket): Promise<void> {
    const view = this.#views.get(socket);
    if (view === undefined) return;
    this.#views.delete(socket);
    await view.stop();
  }

  async #restoreViews(): Promise<void> {
    for (const socket of this.#connections()) {
      const watching = connectionState(socket)?.watching;
      if (watching === undefined) continue;
      const conversationId = watching.conversationId as ConversationId;
      // A tab left on a chat an older version made, which the session no longer holds: that socket alone closes, as
      // on a restart, so the tab reconnects to what the session lists, and the session starts for everyone else.
      if ((await this.#sessionConversation(conversationId)) === undefined) {
        socket.close(1012, "The conversation is no longer part of this session");
        continue;
      }
      await this.#watchConversation(socket, conversationId, { typing: watching.typing });
    }
  }

  #connections(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
  }

  #broadcast(event: ServerEvent): void {
    const message = JSON.stringify(event);
    for (const socket of this.#connections()) this.#sendMessage(socket, message);
  }

  #send(socket: WebSocket, event: ServerEvent): void {
    this.#sendMessage(socket, JSON.stringify(event));
  }

  #sendMessage(socket: WebSocket, message: string): void {
    if (socket.readyState !== WebSocket.READY_STATE_OPEN) return;
    try {
      socket.send(message);
    } catch {
      try {
        socket.close(1011, "Unexpected send error");
      } catch {
        // The socket may already have closed after the ready-state check.
      }
    }
  }

  #setTyping(socket: WebSocket, typing: boolean): void {
    const state = connectionState(socket);
    const watching = state?.watching;
    if (state === null || watching === undefined || watching.typing === typing) return;
    // A closed socket keeps its attachment; it leaves the typers by leaving the open connections.
    if (socket.readyState === WebSocket.READY_STATE_OPEN) {
      setConnectionState(socket, { ...state, watching: { ...watching, typing } });
    }
    this.#broadcastTyping(watching.conversationId as ConversationId);
  }

  #broadcastTyping(conversationId: ConversationId): void {
    const connections = this.#connections().filter(
      (connection) => connectionState(connection)?.watching?.conversationId === conversationId,
    );
    const typers = connections.filter(
      (connection) => connectionState(connection)?.watching?.typing === true,
    );
    for (const receiver of connections) {
      const usernames = [
        ...new Set(
          typers
            .filter((connection) => connection !== receiver)
            .map((connection) => connectionState(connection)?.username)
            .filter((username): username is string => username !== undefined),
        ),
      ].sort((left, right) => left.localeCompare(right));
      this.#send(receiver, { type: "presence.typing", conversationId, usernames });
    }
  }

  /**
   * Arms the session's next look: one durable task that looks at the work in code on its own schedule, which an
   * earlier instance's alarm carries or which starts here. It is armed whether or not anything is watched, because a
   * session that watches nothing must never look healthy. When even that fails, the session says once, in one
   * sentence, that it has stopped watching.
   */
  async #supervise(): Promise<void> {
    const harness = this.#harness;
    if (harness === undefined || this.#erased || this.#deletionBegun) return;
    try {
      const arming = await this.#agent.supervisor.ensure(harness, BACKGROUND_CONTEXT);
      if (arming.armed) return;
      // Nothing is armed to look at this session's work: it says so once, in one sentence, rather than looking healthy.
      await this.#agent.supervisor.stoppedWatching(
        harness,
        arming.reason ?? "the supervisor could not be started",
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      reportError("Arming the session supervisor failed", error);
    }
  }

  /**
   * The one alarm: the earliest sleep, the supervisor's next look, or a recovery heartbeat while work can run,
   * whichever comes first.
   */
  #arm(wake: Wake): Promise<void> {
    // A wake the closing Harness reports after the erasure began, or one of a workspace being deleted, sets no alarm.
    if (this.#erased || this.#deletionBegun) return Promise.resolve();
    // Serialized, so an older wake cannot overwrite a newer, earlier deadline.
    const write = this.#alarmWrites.then(async () => {
      const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
      // `wake.at` is on the Harness clock, which is the default `Date.now`.
      const deletion = this.#pendingDeletion && !wake.active ? Date.now() + 1_000 : undefined;
      const at = [heartbeat, wake.at, deletion]
        .filter((candidate): candidate is number => candidate !== undefined)
        .reduce<number | undefined>(
          (earliest, candidate) =>
            earliest === undefined || candidate < earliest ? candidate : earliest,
          undefined,
        );
      if (at === undefined) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    });
    this.#alarmWrites = write.catch(() => undefined);
    return write;
  }
}
