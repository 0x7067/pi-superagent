import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  defineDocFamily,
  type EntryId,
  Harness,
  type TaskGraph,
  type Wake,
  type WatchHandle,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { IDENTITY_HEADER } from "./auth.ts";
import { normalizeUsername } from "./identity.ts";
import { type Agent, createAgent, DEFAULT_MAX_SUBAGENTS, openrouterModel } from "./chat.ts";
import { githubClient, type GitHubPort } from "./github/client.ts";
import { slackClient, type SlackPort } from "./slack/client.ts";
import { handleSlack } from "./slack/handle.ts";
import type { SlackEvent } from "./slack/events.ts";
import { CONFIG_PATH, parseConfig } from "./github/config.ts";
import { githubGrant } from "./grant.ts";
import { decide, mentions } from "./github/decide.ts";
import {
  REPO_SESSION_ID,
  REPO_SESSION_PREFIX,
  repoSessionName,
  type GitHubEvent,
} from "./github/webhook.ts";
import { sessionIndex } from "./session-index.ts";
import {
  admitPrompt,
  closeWorkItem,
  dispatchChatPrompt,
  dispatchRunFailure,
  forkWorkItemInTx,
  placementOf,
  dispatchFeedback,
  dispatchWorkItem,
  explainEnded,
  explainNotAllowed,
  type Feedback,
  proposeWorkItem,
  WORK_ITEMS_KIND,
  WorkItems,
  proposalSummaries,
  workItemSummaries,
  type WorkItemsState,
} from "./workitems.ts";
import { linuxSandboxes } from "./sandbox/linux.ts";
import { nimbusSandboxes } from "./sandbox/nimbus.ts";
import type { SandboxProvider } from "./sandbox/port.ts";
import { issueNimbusToken } from "@nimbus-sh/sdk/token";
import { NIMBUS_SUBJECT, NIMBUS_TENANT } from "./sandbox/nimbus.ts";
import {
  InvalidClientCommand,
  MAX_CLIENT_FRAME_CHARACTERS,
  parseClientCommand,
  type ClientCommand,
  type ConversationSummary,
  type ServerEvent,
} from "./protocol.ts";
import { DeliverScheduledInstruction, ScheduledList } from "./schedule.ts";
import { searchConversations } from "./search.ts";
import { KeyedSerialQueue } from "./serial.ts";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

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
const CONVERSATION_PAGE_SIZE = 100;

type ConversationCommandReceipt =
  | {
      command: "conversation.create";
      conversationId: ConversationId;
    }
  | {
      command: "conversation.fork";
      conversationId: ConversationId;
      parentConversationId: ConversationId;
      entryId: EntryId;
      /** The conversation a correction replaced, so a retry still stops the earlier try's run. */
      replaced?: ConversationId;
    };

const ConversationCommandReceipts = defineDocFamily<
  {
    receipt?: ConversationCommandReceipt;
  },
  null
>({
  family: true,
  kind: "app.conversation-command-receipt",
  version: 1,
  scope: "session",
  initial: () => ({}),
  // Written once per request ID, so there is no delta history to bound.
  checkpointWhen: () => false,
});

/** What a socket carries through hibernation: who it is and, once it watches one, its conversation. */
type SessionConnectionState = {
  readonly username: string;
  /** Who the Worker verified for this connection; absent when it verified nobody. */
  readonly identity?: string;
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
  const base = {
    username: state.username,
    ...(state.identity === undefined ? {} : { identity: state.identity }),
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

const conversationSummary = (conversation: ConversationRecord): ConversationSummary => ({
  id: conversation.id,
  ...(conversation.parent === undefined
    ? {}
    : {
        parent: {
          conversationId: conversation.parent.conversationId,
          at: conversation.parent.at,
        },
      }),
  ...(conversation.owner === undefined
    ? {}
    : { owner: { conversationId: conversation.owner.conversationId } }),
});

export class Session extends DurableObject<Env> {
  #harness!: Harness;
  #agent!: Agent;
  #sandboxes!: SandboxProvider;
  #activity!: WatchHandle<TaskGraph>;
  /** Instructions waiting for their time, by schedule id; kept current from the commits. */
  readonly #scheduled = new ScheduledList();
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
  #alarmWrites: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.#initialize());
  }

  async #initialize(): Promise<void> {
    // A fallback before anything can throw: an object whose open or recovery fails is started again.
    const fallback = Date.now() + HEARTBEAT_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > fallback) await this.ctx.storage.setAlarm(fallback);

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    const nimbus = nimbusSandboxes({
      // The service binding routes the request; the host only has to parse.
      endpoint: "https://nimbus.internal",
      fetch: (input, init) => this.env.NIMBUS.fetch(input, init),
      token: () =>
        issueNimbusToken(
          { JWT_SECRET: this.env.NIMBUS_JWT_SECRET },
          { tn: NIMBUS_TENANT, sub: NIMBUS_SUBJECT },
        ),
    });
    const linux = linuxSandboxes(this.env.LINUX_SANDBOX);
    const sandboxes: SandboxProvider = (id, kind) => (kind === "linux" ? linux(id) : nimbus(id));
    const github = this.#github();
    const slack = this.#slack();
    const agent = createAgent({
      repo: this.env.GITHUB_REPO,
      // The session list keeps the title; a row made before the agent named sessions carries the repository's name,
      // which is no title of its own.
      sessionTitles: {
        title: async () => {
          const stored = await sessionIndex(this.env).title(REPO_SESSION_ID);
          return stored === undefined || stored === this.env.GITHUB_REPO ? undefined : stored;
        },
        store: async (title) => {
          await sessionIndex(this.env).setTitle(REPO_SESSION_ID, Date.now(), title);
        },
      },
      version: this.env.VERSION.tag ?? "",
      mainModel: openrouterModel(this.env.MAIN_MODEL),
      workerModel: openrouterModel(this.env.WORKER_MODEL),
      maxSubagents: DEFAULT_MAX_SUBAGENTS,
      // Unique per session and valid as a Nimbus sandbox id component.
      sessionKey: this.ctx.id.toString(),
      sandboxes,
      ...(github === undefined
        ? {}
        : {
            workItems: {
              github,
              ...(slack === undefined ? {} : { slack }),
              // GitHub accepts any username with a token as the password.
              git: { username: this.env.GITHUB_BOT_LOGIN, token: this.env.GITHUB_TOKEN },
            },
          }),
    });
    this.#agent = agent;
    this.#sandboxes = sandboxes;
    const harness = await Harness.open(
      storage,
      {
        ...agent.options,
        // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
        onReport: ({ error, ...report }) =>
          reportError("Harness reported a failure", error, report),
        // Called after open and whenever the next wake changes. With `onWake`, the Harness keeps no timer for
        // sleeps: the alarm calls `resume()`. A failed alarm write resets the object; it arms again on restart.
        onWake: (wake) => void this.#arm(wake).catch(() => this.ctx.abort("Alarm write failed")),
      },
      BACKGROUND_CONTEXT,
    );

    // A main conversation made before its agent had today's tools, role and thinking level gets them now.
    await harness.commit(async (tx) => {
      if ((await tx.conversation(ROOT_CONVERSATION_ID)) === undefined) return;
      const stored = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID);
      const tools = stored.tools;
      const current =
        stored.thinkingLevel === agent.mainThinking &&
        Array.isArray(tools) &&
        agent.mainTools.every((name) => tools.includes(name));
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
      activity.start(async (call) => {
        if (call.kind === "value")
          this.#broadcast({ type: "session.activity", activity: call.value });
      });
      // Subagents are created by background tool tasks, not client commands.
      // Notify connected clients when their conversation records are committed.
      harness.observeCommits({
        advance: (publication) => {
          let scheduledChanged = false;
          for (const change of publication.changes) {
            if (
              change.type === "task" &&
              change.value.kind === DeliverScheduledInstruction.definition.name
            ) {
              scheduledChanged = this.#scheduled.track(change.value) || scheduledChanged;
              continue;
            }
            // A work item opened, moved to another status or got its pull request.
            if (change.type === "document") {
              if (change.kind !== "change" || change.record.kind !== WORK_ITEMS_KIND) continue;
              // The value of this kind is the document `WorkItems` defines.
              const state = change.value as unknown as WorkItemsState;
              this.#broadcast({
                type: "session.work-items",
                workItems: workItemSummaries(state),
                proposals: proposalSummaries(state),
              });
              continue;
            }
            if (change.type !== "conversation" || change.value.owner === undefined) continue;
            this.#broadcast({
              type: "conversation.created",
              conversation: conversationSummary(change.value),
            });
          }
          if (scheduledChanged) {
            this.#broadcast({ type: "session.scheduled", scheduled: this.#scheduled.list() });
          }
        },
        end: () => {},
      });
      // After the observer, so no commit falls between; a task seen by both is set twice to the same entry.
      await this.#loadScheduled();
      await this.#restoreViews();
      // Armed before `resume()` runs anything, as for any call that can start work.
      await this.#arm(harness.wake());
      // Continue work a lost instance left, and make due sleeps runnable.
      harness.resume();
    } catch (error) {
      await activity?.stop();
      await harness.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const connectionId = new URL(request.url).searchParams.get("_pk") || crypto.randomUUID();

    this.ctx.acceptWebSocket(server);
    const identity = request.headers.get(IDENTITY_HEADER);
    setConnectionState(server, {
      username: usernameForConnection(connectionId, request),
      ...(identity === null || identity === "" ? {} : { identity }),
    });
    try {
      await this.#connect(server);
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

  /**
   * The GitHub client of the one repository this deployment serves; `undefined` while it is not configured, and in
   * the session of a repository the deployment served before: its alarms still fire, and its work items belong to
   * that repository, so it gets no client for another one.
   */
  #github(): GitHubPort | undefined {
    const { GITHUB_REPO: repo, GITHUB_TOKEN: token } = this.env;
    const name = this.ctx.id.name;
    const formerRepository =
      name !== undefined && name.startsWith(REPO_SESSION_PREFIX) && name !== repoSessionName(repo);
    return repo === "" || token === undefined || token === "" || formerRepository
      ? undefined
      : githubClient({ repo, token });
  }

  /** The Slack client of the bot; `undefined` while no bot token is configured. */
  #slack(): SlackPort | undefined {
    const { SLACK_BOT_TOKEN: token, SLACK_API_URL: apiUrl } = this.env;
    return token === undefined || token === ""
      ? undefined
      : slackClient({ token, ...(apiUrl === undefined || apiUrl === "" ? {} : { apiUrl }) });
  }

  /**
   * A verified Slack event for this session's repository. A mention starts or continues work, judged by the same
   * allow list as GitHub; a plain message counts only in a thread a work item owns.
   */
  async slack(event: SlackEvent): Promise<{ readonly result: string }> {
    const github = this.#github();
    const slack = this.#slack();
    const deps = this.#agent.workItemDeps;
    if (slack === undefined) return { result: "ignored: slack not configured" };
    if (github === undefined || deps === undefined) return { result: "github not configured" };
    if (event.kind !== "mention" && event.kind !== "message") {
      return { result: "ignored: nothing to do" };
    }
    await this.#arm({ ...this.#harness.wake(), active: true });
    const text = await github.readFile(CONFIG_PATH);
    if (text === null) return { result: `ignored: no ${CONFIG_PATH}` };
    const config = parseConfig(text);
    if (config.repo.toLowerCase() !== this.env.GITHUB_REPO.toLowerCase()) {
      return { result: `ignored: ${CONFIG_PATH} names ${config.repo}` };
    }
    const result = await handleSlack(
      {
        harness: this.#harness,
        workItems: this.#agent.workItems,
        deps,
        config,
        github,
        slack,
        event,
      },
      BACKGROUND_CONTEXT,
    );
    return { result };
  }

  /**
   * A verified GitHub delivery for this session's repository. The repository's own `.pi/superagent.yml` decides
   * whether the comment opens work: the allow list and the label rules are read on every delivery.
   */
  async github(event: GitHubEvent): Promise<{ readonly result: string }> {
    const github = this.#github();
    const deps = this.#agent.workItemDeps;
    if (github === undefined || deps === undefined) return { result: "github not configured" };
    if (event.kind === "ignored") return { result: `ignored: ${event.reason}` };
    if (event.repo.toLowerCase() !== this.env.GITHUB_REPO.toLowerCase()) {
      return { result: `ignored: repository ${event.repo} is not served` };
    }
    // Armed before admitting work, as for a prompt.
    await this.#arm({ ...this.#harness.wake(), active: true });
    if (event.kind === "closed") {
      const closed = await closeWorkItem(
        this.#harness,
        this.#sandboxes,
        event.closed,
        BACKGROUND_CONTEXT,
      );
      return { result: closed === undefined ? "ignored: no work item" : "closed" };
    }

    const text = await github.readFile(CONFIG_PATH);
    if (text === null) return { result: `ignored: no ${CONFIG_PATH}` };
    const config = parseConfig(text);
    if (config.repo.toLowerCase() !== event.repo.toLowerCase()) {
      return { result: `ignored: ${CONFIG_PATH} names ${config.repo}` };
    }
    // A delivery concerns one author, so GitHub is asked for that author's write access at most once.
    let writeAccess: Promise<boolean> | undefined;
    const hasWriteAccess = (author: string): Promise<boolean> =>
      (writeAccess ??= github.canWrite(author));
    const admittedBy = async (author: string): Promise<"allow" | "writer" | undefined> => {
      if (config.allow.includes(author.toLowerCase())) return "allow";
      return config.allowWriters && (await hasWriteAccess(author)) ? "writer" : undefined;
    };
    // An explanation is a courtesy: a failure is logged and never changes what the delivery answers.
    const explain = async (send: () => Promise<void>): Promise<void> => {
      try {
        await send();
      } catch (error) {
        reportError("GitHub explanation failed", error);
      }
    };
    const own = (author: string): boolean =>
      author.toLowerCase() === config.mention.slice(1).toLowerCase();
    if (event.kind === "opened") {
      // Work nobody asked for needs a rule the team wrote, and here it only records what the agent would do.
      if (config.triage === "off") return { result: "ignored: triage is off" };
      // Under `triage: start` the team lets the agent begin what it could take, for an author who may ask for work
      // and for issues the agent filed itself. Anyone else's issue is only proposed.
      const starts =
        config.triage === "start" &&
        !config.dryRun &&
        (own(event.issue.author) || (await admittedBy(event.issue.author)) !== undefined);
      if (own(event.issue.author) && !starts) return { result: "ignored: own issue" };
      const ignored = config.rules.find(
        (rule) => rule.action === "ignore" && event.issue.labels.includes(rule.label),
      );
      if (ignored !== undefined) return { result: "ignored by rule" };
      return {
        result: await proposeWorkItem(
          this.#harness,
          this.#agent.workItems,
          event.issue,
          BACKGROUND_CONTEXT,
          starts ? placementOf(config) : undefined,
        ),
      };
    }
    if (event.kind === "run-failed") {
      if (event.run.branch !== config.baseBranch) {
        return { result: `ignored: run on ${event.run.branch}` };
      }
      return {
        result: await dispatchRunFailure(
          this.#harness,
          this.#agent.workItems,
          deps,
          config,
          event.run,
          BACKGROUND_CONTEXT,
        ),
      };
    }
    // What an allowed person or an automated reviewer writes on a work item's pull request goes to its worker,
    // mention or not: the thread is the work item's own.
    const feedback: Feedback | undefined =
      event.kind === "feedback"
        ? event.feedback
        : event.trigger.pullRequest === true
          ? {
              pull: event.trigger.issue,
              id: `comment-${event.trigger.commentId}`,
              commentId: event.trigger.commentId,
              author: event.trigger.author,
              body: event.trigger.body,
              bot: event.trigger.bot === true,
            }
          : undefined;
    if (feedback !== undefined) {
      if (own(feedback.author)) return { result: "ignored: own comment" };
      const admitted = feedback.bot ? "bot" : await admittedBy(feedback.author);
      if (admitted !== undefined) {
        const result = await dispatchFeedback(
          this.#harness,
          this.#agent.workItems,
          {
            ...feedback,
            grant: githubGrant(feedback.author, admitted),
          },
          BACKGROUND_CONTEXT,
        );
        if (
          result === "no work item" &&
          !feedback.bot &&
          (event.kind === "feedback" || !mentions(feedback.body, config.mention))
        ) {
          await explain(() => explainEnded(this.#harness, github, feedback, BACKGROUND_CONTEXT));
        }
        if (result !== "no work item" || event.kind === "feedback") return { result };
      } else {
        await explain(() =>
          explainNotAllowed(
            this.#harness,
            github,
            {
              thread: feedback.pull,
              author: feedback.author,
              pull: feedback.pull,
              writer: () => hasWriteAccess(feedback.author),
            },
            BACKGROUND_CONTEXT,
          ),
        );
        if (event.kind === "feedback") {
          return { result: `ignored: author ${feedback.author} not in allow list` };
        }
      }
    }
    if (event.kind === "feedback") return { result: "ignored: no work item" };
    // Write access counts only for a person not already on the list; a bot never gets it.
    const writer =
      config.allowWriters &&
      event.trigger.bot !== true &&
      !own(event.trigger.author) &&
      !config.allow.includes(event.trigger.author.toLowerCase())
        ? await hasWriteAccess(event.trigger.author)
        : false;
    const decision = decide({ ...event.trigger, writer }, config);
    if (
      !decision.act &&
      decision.why === "not allowed" &&
      mentions(event.trigger.body, config.mention)
    ) {
      await explain(() =>
        explainNotAllowed(
          this.#harness,
          github,
          {
            thread: event.trigger.issue,
            author: event.trigger.author,
            bot: event.trigger.bot === true,
            writer: () => hasWriteAccess(event.trigger.author),
          },
          BACKGROUND_CONTEXT,
        ),
      );
    }
    if (!decision.act) return { result: `skipped: ${decision.reason}` };
    const grant = githubGrant(event.trigger.author, decision.allowedBy, decision.label);
    const result = await dispatchWorkItem(
      this.#harness,
      this.#agent.workItems,
      deps,
      config,
      event.trigger,
      grant,
      BACKGROUND_CONTEXT,
    );
    return { result: `${result}: ${decision.reason}` };
  }

  override async alarm(): Promise<void> {
    // Armed before `resume()` can start work, as on open.
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
    // Alarms are at-least-once, and `onWake` repeats no unchanged wake: an early or spurious alarm would otherwise
    // leave the heartbeat armed with nothing to do. `wake()` already counts the work `resume()` made runnable.
    await this.#arm(this.#harness.wake());
  }

  override async webSocketMessage(socket: WebSocket, message: WSMessage): Promise<void> {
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

  async #connect(server: WebSocket): Promise<void> {
    const root = await this.#harness.root(BACKGROUND_CONTEXT);
    await this.#sendSessionSnapshot(server);
    await this.#watchConversation(server, root.id);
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
        await this.#watchConversation(socket, command.conversationId as ConversationId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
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
        const found = await searchConversations(
          { commit: (run, context) => this.#harness.commit(run, context) },
          command.term,
          BACKGROUND_CONTEXT,
        );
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
      case "conversation.create": {
        const conversationId = await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
          const existing = doc.receipt;
          if (existing !== undefined) {
            if (existing.command !== command.type) {
              throw new Error(
                `Request ${command.requestId} was already used for ${existing.command}`,
              );
            }
            return existing.conversationId;
          }
          const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
          doc.receipt = {
            command: command.type,
            conversationId: conversation.id,
          };
          return conversation.id;
        }, BACKGROUND_CONTEXT);
        await this.#watchConversation(socket, conversationId);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId,
        });
        return;
      }
      case "conversation.fork": {
        const parentConversationId = command.conversationId as ConversationId;
        const entryId = command.entryId as EntryId;
        const deps = this.#agent.workItemDeps;
        const connection = connectionState(socket);
        const forked = await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
          const existing = doc.receipt;
          if (existing !== undefined) {
            if (
              existing.command !== command.type ||
              existing.parentConversationId !== parentConversationId ||
              existing.entryId !== entryId
            ) {
              throw new Error(`Request ${command.requestId} was already used for another command`);
            }
            return { conversationId: existing.conversationId, replaced: existing.replaced };
          }
          // A fork of a work item's conversation corrects that item or starts one of its own; any other fork is a
          // conversation.
          const result =
            deps === undefined
              ? {
                  conversationId: (
                    await tx.forkConversation(parentConversationId, entryId, {
                      ownership: { kind: "ownerless" },
                    })
                  ).id,
                  replaced: undefined,
                }
              : await forkWorkItemInTx(
                  tx,
                  await tx.doc(WorkItems),
                  deps,
                  this.#agent.workItems.promote,
                  {
                    parentConversationId,
                    entryId,
                    ...(command.direction === undefined ? {} : { direction: command.direction }),
                    ...(command.kind === undefined ? {} : { kind: command.kind }),
                    by: connection?.identity ?? connection?.username ?? "Guest",
                    ...(connection?.identity === undefined
                      ? {}
                      : {
                          grant: {
                            source: "chat" as const,
                            by: connection.identity,
                            strength: "explicit" as const,
                            allowedBy: "access" as const,
                          },
                        }),
                  },
                );
          doc.receipt = {
            command: command.type,
            conversationId: result.conversationId,
            parentConversationId,
            entryId,
            ...(result.replaced === undefined ? {} : { replaced: result.replaced }),
          };
          return { conversationId: result.conversationId, replaced: result.replaced };
        }, BACKGROUND_CONTEXT);
        // A correction replaces the item's conversation: the earlier try's run stops, so it cannot push after the fork.
        if (forked.replaced !== undefined) {
          await (
            await this.#harness.conversation(forked.replaced, BACKGROUND_CONTEXT)
          )?.abort(BACKGROUND_CONTEXT);
        }
        await this.#watchConversation(socket, forked.conversationId);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: forked.conversationId,
        });
        return;
      }
      case "prompt.submit": {
        this.#setTyping(socket, false);
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const connection = connectionState(socket);
        // A person's message in a work item's conversation is a request to its worker, as one passed on from the
        // chat is: the harness prepares the sandbox and opens the pull request. Any other conversation takes it.
        const routed = await dispatchChatPrompt(
          this.#harness,
          this.#agent.workItems,
          {
            conversationId: conversation.id,
            content: command.content,
            requestId: command.requestId,
            author: connection?.username ?? "Guest",
            ...(connection?.identity === undefined ? {} : { identity: connection.identity }),
          },
          BACKGROUND_CONTEXT,
        );
        if (routed === "closed") {
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: false,
            error: { code: "closed", message: "This work item is closed." },
          });
          return;
        }
        if (routed === "enqueued") {
          // Arm before the worker runs: an instance that dies in between is still woken.
          await this.#arm({ ...this.#harness.wake(), active: true });
          this.#send(socket, {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            conversationId: conversation.id,
          });
          return;
        }
        await this.#listPrompt(command.content);
        // Arm before admitting work: `onWake` runs after the commit, so an instance that dies in between is
        // still woken. An early alarm is harmless; a missing one strands the turn.
        await this.#arm({ ...this.#harness.wake(), active: true });
        const submissionId = await admitPrompt(
          this.#harness,
          conversation,
          {
            content: attributedPrompt(
              connectionState(socket)?.username ?? "Guest",
              command.content,
            ),
            requestId: command.requestId,
          },
          connectionState(socket)?.identity,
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

  /** Keeps the session list current: this session was used now, and its first request gives it its title. */
  async #listPrompt(content: string): Promise<void> {
    try {
      await sessionIndex(this.env).touch(REPO_SESSION_ID, Date.now());
      // Naming is its own task, so the prompt goes through and the model names the session after it.
      await this.#agent.sessionTitles.name(this.#harness, content, BACKGROUND_CONTEXT);
    } catch (error) {
      // The list is a convenience; a prompt goes through without it.
      reportError("Session list update failed", error);
    }
  }

  async #requireConversation(id: ConversationId): Promise<Conversation> {
    const conversation = await this.#harness.conversation(id, BACKGROUND_CONTEXT);
    if (conversation === undefined) throw new Error(`Conversation ${id} does not exist`);
    return conversation;
  }

  async #sendSessionSnapshot(socket: WebSocket): Promise<void> {
    this.#send(socket, await this.#sessionSnapshotEvent());
  }

  async #broadcastSessionSnapshot(): Promise<void> {
    this.#broadcast(await this.#sessionSnapshotEvent());
  }

  /** Reads the instructions already waiting, as an earlier instance left them. */
  async #loadScheduled(): Promise<void> {
    await this.#harness.commit(async (tx) => {
      for (const status of ["pending", "sleeping"] as const) {
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanTasks(
            { kind: DeliverScheduledInstruction.definition.name, status },
            CONVERSATION_PAGE_SIZE,
            cursor,
          );
          for (const task of page.items) this.#scheduled.track(task);
          cursor = page.next;
        } while (cursor !== undefined);
      }
    }, BACKGROUND_CONTEXT);
  }

  async #sessionSnapshotEvent(): Promise<ServerEvent> {
    const conversations = await this.#sessionSnapshot();
    const state = await this.#harness.snapshot(WorkItems, BACKGROUND_CONTEXT);
    const workItems = workItemSummaries(state);
    const proposals = proposalSummaries(state);
    const scheduled = this.#scheduled.list();
    return {
      type: "session.snapshot",
      session: {
        conversations,
        activity: this.#activity.value,
        ...(workItems.length === 0 ? {} : { workItems }),
        ...(proposals.length === 0 ? {} : { proposals }),
        ...(scheduled.length === 0 ? {} : { scheduled }),
      },
    };
  }

  #sessionSnapshot(): Promise<readonly ConversationSummary[]> {
    return this.#harness.commit(async (tx) => {
      const conversations: ConversationSummary[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        conversations.push(...page.items.map(conversationSummary));
        cursor = page.next;
      } while (cursor !== undefined);
      return conversations;
    }, BACKGROUND_CONTEXT);
  }

  async #watchConversation(
    socket: WebSocket,
    conversationId: ConversationId,
    restoreTyping = false,
  ): Promise<void> {
    this.#setTyping(socket, false);
    await this.#stopView(socket);
    const username = connectionState(socket)?.username ?? "Guest";
    const identity = connectionState(socket)?.identity;
    const identified = identity === undefined ? {} : { identity };
    setConnectionState(socket, { username, ...identified });
    const conversation = await this.#requireConversation(conversationId);
    // A window over the transcript and the conversation's built-in documents: the run, the streamed answer, tool
    // progress, the queue, the agent, and usage. The client pages older entries with `conversation.entries`.
    const view = await conversation.watch(BACKGROUND_CONTEXT);
    this.#views.set(socket, view);
    setConnectionState(socket, {
      username,
      ...identified,
      watching: { conversationId, typing: restoreTyping },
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
      if (watching !== undefined) {
        await this.#watchConversation(
          socket,
          watching.conversationId as ConversationId,
          watching.typing,
        );
      }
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

  /** The one alarm: the earliest sleep, or a recovery heartbeat while work can run, whichever comes first. */
  #arm(wake: Wake): Promise<void> {
    // Serialized, so an older wake cannot overwrite a newer, earlier deadline.
    const write = this.#alarmWrites.then(async () => {
      const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
      // `wake.at` is on the Harness clock, which is the default `Date.now`.
      const at =
        heartbeat === undefined || wake.at === undefined
          ? (heartbeat ?? wake.at)
          : Math.min(heartbeat, wake.at);
      if (at === undefined) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    });
    this.#alarmWrites = write.catch(() => undefined);
    return write;
  }
}
