import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { envApiKeyAuth } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  type Harness,
  ROOT_CONVERSATION_ID,
  section,
  type HarnessOptions,
  type Tx,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { answersBackgroundTurn, createApprovals } from "./approvals.ts";
import { fetchUrlTool } from "./fetch.ts";
import { createGroupExtension } from "./group.ts";
import { createTemplateExtension, type TemplateStore } from "./templates.ts";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  connectorOutward,
  Connectors,
  createConnectorExtension,
  type FetchLike,
  signingFetch,
} from "./connectors.ts";
import { type McpPort, type McpRegistry, mcpOutward, mcpRegistry, sdkMcpPort } from "./mcp.ts";
import { type SecretBox, secretBox } from "./secrets.ts";
import { createVaultExtension, type LoginBrowser } from "./vault.ts";
import { createHandoffExtension } from "./handoff.ts";
import { createGhTool, createGhRunner, type GhRunner } from "./github/gh.ts";
import { createRepositoryStateTools, stateGhRunner } from "./github/state.ts";
import { imageGuardHooks } from "./image-guard.ts";
import { emptyAnswerHooks } from "./empty-answer.ts";
import { outputCapHooks } from "./output-cap.ts";
import { createSpendWatch, type SpendPort, type SpendWatch } from "./model-spend.ts";
import { conversationLifecycle, type ConversationLifecycle } from "./conversation-lifecycle.ts";
import { createWorkerCoding, type WorkerCoding } from "./coding.ts";
import { assignComputer, computerExtension } from "./computer.ts";
import { skillsExtension, skillTools } from "./skills.ts";
import { createPagesExtension, type PageStore } from "./pages.ts";
import { type BrowserToolsOptions, createBrowserExtension } from "./browser.ts";
import { guardExtension } from "./guard.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";
import type { SandboxProvider } from "./sandbox/port.ts";
import { DeliverScheduledInstruction } from "./schedule.ts";
import { createTriggerExtension, triggerPath } from "./triggers.ts";
import { createSupervisorExtension, type SupervisorExtension } from "./supervisor.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";
import {
  createSubagentExtensions,
  type ModelRef,
  SandboxAssignment,
  THINKING_LEVEL,
} from "./subagents.ts";
import {
  createSessionTitleExtension,
  type SessionTitles,
  type SessionTitlePort,
} from "./session-title.ts";
import { createPersonChatTitles, type PersonChatTitles } from "./person-chat.ts";
import {
  createCancelScheduleTool,
  pauseScheduleTool,
  resumeScheduleTool,
  createChangeScheduleTool,
  DEPLOYED_VERSION_TOOL_NAME,
  deployedVersionTool,
  listSchedulesTool,
  nothingToReportTool,
  scheduleTool,
} from "./tools.ts";
import { memoryExtension, memoryTools } from "./memory.ts";
import { createEmailExtension, type EmailSender, emailOutward } from "./email.ts";
import {
  createRepositoryExtension,
  createWorkItemExtension,
  personOfTurn,
  workGitToken,
  type WorkItemDeps,
  type WorkItemExtension,
} from "./workitems.ts";

/**
 * `opendesign`, the provider before OpenCode Go, answered by OpenCode Go with the same model ids. A task checkpoint
 * keeps the model it started with: a compaction an earlier deployment left in `summarize` or `retry` asks for
 * `opendesign/...`, and the session's model migration can change conversations but not checkpoints. Remove it once
 * no unfinished task names `opendesign`.
 */
function opendesignOnOpencodeGo() {
  return createProvider({
    id: "opendesign",
    name: "OpenCode Go",
    auth: { apiKey: envApiKeyAuth("OpenCode API key", ["OPENCODE_API_KEY"]) },
    models: Object.values(OPENCODE_GO_MODELS).map((model) => ({
      ...model,
      provider: "opendesign",
    })),
    api: {
      "anthropic-messages": withOpenCodeSessionHeader(anthropicMessagesApi()),
      "google-generative-ai": withOpenCodeSessionHeader(googleGenerativeAIApi()),
      "openai-completions": withOpenCodeSessionHeader(openAICompletionsApi()),
      "openai-responses": withOpenCodeSessionHeader(openAIResponsesApi()),
    },
  });
}

const models = createModels();
models.setProvider(deepseekProvider());
models.setProvider(openrouterProvider());
models.setProvider(opencodeGoProvider());
models.setProvider(opendesignOnOpencodeGo());

export const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash";
export const DEFAULT_MAX_SUBAGENTS = 3;

/**
 * A model named `<provider>/<model id>`, such as `openrouter/deepseek/deepseek-v4.1-flash` or
 * `openrouter/z-ai/glm-5.3-flash`; empty or absent names the default.
 */
export function modelRef(name: string | undefined): ModelRef {
  const spec = name === undefined || name === "" ? DEFAULT_MODEL : name;
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) {
    throw new Error(`Model "${spec}" must be <provider>/<model id>`);
  }
  return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

export type AgentConfig = {
  readonly conversations?: ConversationLifecycle;
  /** Where bot templates are kept (src/templates.ts); without it a bot can neither share nor import one. */
  readonly templates?: TemplateStore;
  readonly models?: Models;
  /** Model of the main chat agent. */
  readonly mainModel: ModelRef;
  /** Model of subagents and work items. */
  readonly workerModel: ModelRef;
  readonly maxSubagents: number;
  /** Prefix of every sandbox id, unique to the session. */
  readonly sessionKey: string;
  /** Where subagent tools run; without it subagents have no files or shell. */
  readonly sandboxes: SandboxProvider | undefined;
  /** The workspace's browser, beside its computer; without it the computer has none. */
  readonly browser?: BrowserToolsOptions;
  /** Where worker scripts run, separate from the coding tools' workspace. */
  readonly codemodeSandbox?: CodemodeSandboxBase;
  /** Minimum time between progress reports delivered per subagent. */
  readonly progressThrottleMs?: number;
  /** The GitHub side of work items; without it the session opens none. */
  readonly workItems?: Pick<WorkItemDeps, "github" | "git" | "slack" | "readConfig">;
  /** `owner/name` of the served repository, for the `gh` of a work item's worker. */
  readonly repo?: string;
  /** The session list that keeps the title the agent gives the session; without it a session keeps none. */
  readonly sessionTitles?: SessionTitlePort;
  /** The commit the deployed Worker runs, as `/api/sessions` reports it; empty when its build has no tag. */
  readonly version?: string;
  /**
   * The commit the deployed Worker runs, read each time it is needed: a deploy reaches a live session's object without
   * reopening it, so the supervisor asks rather than keeping the value it saw first.
   */
  readonly deployedVersion?: () => string;
  /**
   * The session's Harness, read when a tool needs it: `cancel_schedule` and `change_schedule` end and move delivery
   * tasks, which a tool's own transaction cannot reach. The session hands it in as it opens one.
   */
  readonly harness?: () => Harness | undefined;
  /** Where the watch reads and writes the day's spend, and where its one line goes; absent, it keeps both in memory. */
  readonly spend?: SpendPort;
  /**
   * The clock the watch reads, which must be the Harness's own so a pause runs out when a test says it does; absent,
   * the wall clock, which is what the Harness uses.
   */
  readonly spendClock?: () => number;
  /**
   * The URL a trigger's calls go to, as the session knows its own address; absent, the trigger's path, which a person
   * reads against the address they open the app at.
   */
  readonly triggerUrl?: (id: string) => string;
  /** Where published pages and results are kept, off the computer; without it a workspace keeps none. */
  readonly pages?: PageStore;
  /** Sends the workspace's email through Cloudflare; absent, a bot's `send_email` says the workspace cannot send. */
  readonly sendEmail?: EmailSender;
  /**
   * The box the workspace's credentials are sealed in (connected apps, MCP tokens, vault logins); absent, one with no
   * key, which refuses to keep any credential and says so.
   */
  readonly secrets?: SecretBox;
  /** The Worker's own network for connected apps and MCP servers; tests pass a stub. */
  readonly fetch?: FetchLike;
  /** How the session reaches MCP servers; absent, the MCP SDK over {@link fetch}, signed by the connectors. */
  readonly mcp?: McpPort;
  /**
   * The workspace's browser as the vault fills a login into it; absent while the workspace has none. Named apart from
   * `browser`, the browser tools' options.
   */
  readonly loginBrowser?: () => LoginBrowser | undefined;
};

export type Agent = {
  readonly options: HarnessOptions;
  readonly workItems: WorkItemExtension;
  /** What work items need besides GitHub; `undefined` while GitHub or the sandbox is not configured. */
  readonly workItemDeps: WorkItemDeps | undefined;
  /** The model a new main conversation of this session gets. */
  readonly mainModel: ModelRef;
  /** The model of this session's work items and subagents. */
  readonly workerModel: ModelRef;
  /** Names of the tools a new main conversation of this session gets. */
  readonly mainTools: readonly string[];
  /** The tools every chat a person starts gets: the main agent's, with the workspace's computer where there is one. */
  readonly chatTools: readonly string[];
  /** The thinking level a new main conversation of this session gets. */
  readonly mainThinking: string;
  /** The session's supervisor: one durable task that looks at the work in code, and the session starts it. */
  readonly supervisor: SupervisorExtension;
  readonly upgradeIdleWorker: WorkerCoding["upgradeIdle"];
  /** The session's model spend: the one check every model call passes, and what it stops. */
  readonly spend: SpendWatch;
  /** Gives the main conversation the agent this session's new conversations start with. */
  configureMain(tx: Tx, conversationId?: ConversationId): Promise<void>;
  /** Names the session after its first request, once. */
  readonly sessionTitles: SessionTitles;
  /** Names a chat a person started after its first message, once. */
  readonly personChats: PersonChatTitles;
  /** The workspace's MCP servers in the registry: replaced in place when the list changes. */
  readonly mcp: McpRegistry;
  /** How the session reaches MCP servers. */
  readonly mcpPort: () => McpPort;
  /** The box the workspace's credentials are sealed in. */
  readonly secrets: SecretBox;
};

export function createChatHarnessOptions(config: Partial<AgentConfig> = {}): HarnessOptions {
  return createAgent(config).options;
}

/** Application-owned, platform-independent agent composition. */
export function createAgent(config: Partial<AgentConfig> = {}): Agent {
  const sandboxes = config.sandboxes;
  const workerModel = config.workerModel ?? modelRef(undefined);
  const sessionKey = config.sessionKey ?? "session";
  // What the code that starts a model turn reads, and what the one config read of every decision feeds.
  const spend = createSpendWatch(config.spend, config.spendClock);
  const workItemDeps: WorkItemDeps | undefined =
    config.workItems === undefined || sandboxes === undefined
      ? undefined
      : { ...config.workItems, sandboxes, workerModel, sessionKey, spend };
  // The gate every conversation passes last. Who is in a run is read through the session's Harness: a hook reads only
  // documents, and the submissions of a run are not one. Without a Harness nobody is, and an approval expires.
  // A routine's run, an email or a fired trigger is background work, whoever's identity it carries.
  const approvals = createApprovals({
    person: async (conversationId, context) => {
      const harness = config.harness?.();
      return harness === undefined
        ? undefined
        : harness.commit(
            async (tx) =>
              (await answersBackgroundTurn(tx, conversationId))
                ? undefined
                : personOfTurn(tx, conversationId),
            context,
          );
    },
    outward: { ...emailOutward, ...connectorOutward, ...mcpOutward },
  });
  const coding = createWorkerCoding(config.codemodeSandbox, approvals.extension);
  const workItems = createWorkItemExtension(workItemDeps, coding);
  const sessionTitles = createSessionTitleExtension(
    config.sessionTitles ?? { title: async () => undefined, store: async () => undefined },
    // The repository the deployment serves, so a session's title never names one it does not serve.
    config.repo,
  );
  const personChats = createPersonChatTitles(config.repo);
  const subagents = createSubagentExtensions(
    {
      workerModel,
      maxConcurrent: config.maxSubagents ?? DEFAULT_MAX_SUBAGENTS,
      sessionKey,
      sandboxes,
      ...(config.progressThrottleMs === undefined
        ? {}
        : { progressThrottleMs: config.progressThrottleMs }),
      spend,
    },
    coding,
  );
  const versionTool = deployedVersionTool(config.version ?? "");
  const sessionHarness = (): Harness | undefined => config.harness?.();
  const cancelScheduleTool = createCancelScheduleTool(sessionHarness);
  const handoff = createHandoffExtension(sessionHarness);
  const pages = createPagesExtension(config.pages);
  const groups = createGroupExtension(sessionHarness);
  const templates = createTemplateExtension({
    harness: sessionHarness,
    store: () => config.templates,
  });
  const email = createEmailExtension({
    harness: sessionHarness,
    ...(config.sendEmail === undefined ? {} : { send: config.sendEmail }),
  });
  const changeScheduleTool = createChangeScheduleTool(sessionHarness);
  const triggers = createTriggerExtension({ url: config.triggerUrl ?? ((id) => triggerPath(id)) });
  const deployedVersionExtension = defineExtension({
    name: "deployed-version",
    tools: [versionTool],
  });
  // Connected apps, MCP servers and the vault (docs/adr/0001-bots.md): every bot's, with credentials the Worker holds
  // and adds on the way out, never on the computer and never in a model's context.
  const secrets = config.secrets ?? secretBox(undefined, sessionKey);
  const connectors = createConnectorExtension({
    box: () => secrets,
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
  const vault = createVaultExtension({
    box: () => secrets,
    ...(config.loginBrowser === undefined ? {} : { browser: config.loginBrowser }),
  });
  const toolSearch = createToolSearchExtension();
  let sdkPort: McpPort | undefined;
  const mcpPort = (): McpPort =>
    config.mcp ??
    (sdkPort ??= sdkMcpPort(
      signingFetch(
        async () =>
          (await sessionHarness()?.snapshot(Connectors, BACKGROUND_CONTEXT))?.connectors ?? [],
        secrets,
        config.fetch,
      ),
    ));
  /**
   * The session's one gh runner: the read-only command path the `gh` tool, the state tools below and the
   * supervisor's deploy watch all go through, so every read of CI, checks and deploys is one seam, and a fix or a
   * bound in it is a fix in all three. It is offered even where GitHub is not configured, because a read that cannot
   * run must say so plainly rather than leave the agent to infer there is no CI.
   */
  const gh: GhRunner = stateGhRunner({ github: config.workItems?.github, repo: config.repo });
  const stateTools = [
    createGhTool(gh),
    ...createRepositoryStateTools({
      gh,
      repo: config.repo ?? "",
      baseBranch: async () => (await workItems.currentConfig())?.baseBranch ?? "main",
      deployedVersion: config.deployedVersion ?? (() => config.version ?? ""),
    }),
  ];
  const repositoryStateExtension = defineExtension({
    name: "repository-state",
    tools: [...stateTools],
  });
  const supervisor = createSupervisorExtension({
    workItems,
    // The session's GitHub side is what reading a pull request needs, and it is the port, not the repository's name,
    // that says whether the session has one. The deploy watch reads through the gh path as the tools do, and without
    // a repository name it claims nothing rather than calling a path that refuses.
    ...(config.workItems?.github === undefined ? {} : { github: config.workItems.github }),
    ...(config.repo === undefined ? {} : { gh, repo: config.repo }),
    ...(sandboxes === undefined ? {} : { sandboxes }),
    deployedVersion: config.deployedVersion ?? (() => config.version ?? ""),
    ...(config.harness === undefined ? {} : { harness: config.harness }),
    spend,
  });
  const chatExtension = defineExtension({
    name: "chat",
    tasks: [DeliverScheduledInstruction, supervisor.task],
    tools: [
      scheduleTool,
      listSchedulesTool,
      cancelScheduleTool,
      changeScheduleTool,
      pauseScheduleTool,
      resumeScheduleTool,
      nothingToReportTool,
      searchHistoryTool,
      fetchUrlTool,
    ],
    // This conversation is where a person's images arrive: each one is checked before a request carries it.
    hooks: [...imageGuardHooks, ...outputCapHooks, ...emptyAnswerHooks],
    sections: [
      section(
        "preamble",
        () =>
          "You are a concise assistant. User messages may begin with a display name in brackets; treat it as speaker attribution.",
        { tag: false },
      ),
      section(
        // The agent serves the repository it is made of: saying so lets it answer what it can do from its own files.
        "self",
        () =>
          `The repository this session serves${config.repo === undefined ? "" : `, ${config.repo},`} is your own ` +
          "code: your tools, your extensions and this prompt are files in it, and the Worker you run in is that " +
          `repository's deployment, whose commit ${DEPLOYED_VERSION_TOOL_NAME} reports. When someone asks what you ` +
          "can do, read those files before you call a capability unavailable.",
        { tag: false },
      ),
      section(
        "clock",
        // Minute precision: finer values would append a system-prompt delta on every request.
        () => `Current time: ${new Date().toISOString().slice(0, 16)}Z.`,
        { tag: false },
      ),
      section(
        "scheduled",
        () =>
          "An input beginning \"Scheduled instruction due now:\" is this session's own reminder, not a person's " +
          "message: carry it out exactly as written, including when it says to stay silent. Until its condition to " +
          "speak is decided, check silently — no progress narration and no account of what you are reading, in any " +
          "round: words written beside an earlier tool call are a message a person receives, and ending the run does " +
          "not erase them. When the condition does not hold, end the check by calling `nothing_to_report` on its own, " +
          "as the whole of your reply. A scheduled check reaches a person only when it has something to tell them.",
        { tag: false },
      ),
    ],
  });
  const registry = createRegistry();
  registry.install(chatExtension);
  registry.install(memoryExtension);
  registry.install(computerExtension);
  registry.install(skillsExtension);
  registry.install(pages.extension);
  registry.install(handoff.extension);
  registry.install(groups.extension);
  registry.install(templates.extension);
  const browser = config.browser === undefined ? undefined : createBrowserExtension(config.browser);
  if (browser !== undefined) registry.install(browser.extension);
  registry.install(email.extension);
  registry.install(sessionTitles.extension);
  registry.install(personChats.extension);
  registry.install(deployedVersionExtension);
  registry.install(repositoryStateExtension);
  registry.install(conversationSearchExtension);
  registry.install(triggers.extension);
  registry.install(connectors.extension);
  registry.install(vault.extension);
  registry.install(toolSearch);
  // Installed empty here; the session installs it again with its servers once its storage is open.
  const mcp = mcpRegistry(registry, mcpPort);
  registry.install(subagents.parent);
  for (const extension of coding.extensions) registry.install(extension);
  registry.install(subagents.worker);
  registry.install(subagents.guard);
  registry.install(workItems.extension);
  const repository = createRepositoryExtension({
    github: config.workItems?.github,
    deps: workItemDeps,
    promote: workItems.promote,
    currentConfig: workItems.currentConfig,
    ...(config.workItems?.readConfig === undefined
      ? {}
      : { readConfig: config.workItems.readConfig }),
    worker: workItems.worker,
    decideAdmission: workItems.decideAdmission,
    ...(config.conversations === undefined
      ? {}
      : { reconcileMerged: config.conversations.reconcileMerged }),
  });
  registry.install(repository.extension);
  registry.install(approvals.extension);
  const lifecycle =
    config.conversations === undefined ? undefined : conversationLifecycle(config.conversations);
  if (lifecycle !== undefined) registry.install(lifecycle.extension);
  // Without GitHub the repository's tools could only fail, so the main agent does not get them.
  const withGitHub = config.workItems?.github !== undefined;
  // The workspace's computer (ADR 0001): the conversations a person talks to run the workers' coding tools, behind
  // the same guard, on one sandbox the session keeps. Without sandboxes there is no computer, and the tools could only
  // fail. A repository's main conversation routes the work to workers and changes nothing itself (AGENTS.md), so it
  // keeps no computer until the coding template moves the repository's work to a bot of its own.
  const hasComputer = sandboxes !== undefined;
  // Skills are files on the computer: a conversation without one has nowhere to keep or read them.
  // Pages and results are published from the computer's files, so they come with it.
  const computer = coding.agent(
    [guardExtension, computerExtension, skillsExtension, pages.extension],
    [...skillTools, ...pages.tools],
  );
  // The main agent's own extensions; the approvals gate is selected after them, and after the computer's, so it runs last.
  const mainExtensions = [
    chatExtension,
    memoryExtension,
    handoff.extension,
    triggers.extension,
    connectors.extension,
    vault.extension,
    toolSearch,
    mcp.extension(),
    email.extension,
    groups.extension,
    templates.extension,
    sessionTitles.extension,
    personChats.extension,
    deployedVersionExtension,
    repositoryStateExtension,
    subagents.parent,
    ...(lifecycle === undefined ? [] : [lifecycle.extension]),
    ...(withGitHub ? [repository.extension] : []),
  ];
  // The computer's browser half, a container of its own the bots share (src/browser.ts).
  const browserParts =
    browser === undefined
      ? { extensions: [], tools: [] }
      : { extensions: [browser.extension], tools: browser.tools };
  const defaultAgent = {
    model: config.mainModel ?? modelRef(undefined),
    thinkingLevel: THINKING_LEVEL,
    extensions: [...mainExtensions, approvals.extension],
    tools: [
      scheduleTool,
      listSchedulesTool,
      cancelScheduleTool,
      changeScheduleTool,
      pauseScheduleTool,
      resumeScheduleTool,
      nothingToReportTool,
      searchHistoryTool,
      fetchUrlTool,
      ...memoryTools,
      ...handoff.tools,
      ...groups.tools,
      ...templates.tools,
      ...email.tools,
      versionTool,
      ...triggers.tools,
      ...connectors.tools,
      ...vault.tools,
      ...(toolSearch.tools ?? []),
      ...stateTools,
      ...subagents.parentTools,
      ...(lifecycle === undefined ? [] : [lifecycle.tool]),
      ...(withGitHub ? repository.tools : []),
      approvals.tool,
    ],
  };
  /** The main agent on the workspace's computer: every conversation a person talks to, but a repository's main one. */
  const computerAgent = hasComputer
    ? {
        ...defaultAgent,
        // The browser comes before the computer's extensions, which end with the approvals gate (createWorkerCoding).
        extensions: [...mainExtensions, ...browserParts.extensions, ...computer.extensions],
        tools: [...defaultAgent.tools, ...computer.tools, ...browserParts.tools],
      }
    : defaultAgent;
  const agentOf = (id: ConversationId) =>
    withGitHub && id === ROOT_CONVERSATION_ID ? defaultAgent : computerAgent;

  /** A conversation a person talks to: the main agent, on the workspace's computer. */
  const configureMain = async (
    tx: Tx,
    id: ConversationId = ROOT_CONVERSATION_ID,
  ): Promise<void> => {
    const agent = agentOf(id);
    // Every bot gets the MCP servers' tools as they are installed now; a change of the list enables its new ones.
    await configure(tx, id, { ...agent, tools: [...agent.tools, ...mcp.tools()] });
    if (agent === computerAgent && hasComputer) await assignComputer(tx, id, sessionKey);
  };

  const options: HarnessOptions = {
    // Every model call of every conversation passes the watch, which is the one place a provider's refusal and the
    // session's own ceiling are read.
    models: () => spend.models(config.models ?? models),
    registry,
    settings: {
      extensions: [chatExtension, approvals.extension],
      // While the session may not spend, a refusal is not retried: the wait is the pause, not the retry policy.
      get retry() {
        return spend.spend() === undefined ? undefined : { enabled: false };
      },
    },
    // A conversation gets an execution environment only once it is assigned a sandbox, as subagents are.
    env: async ({ conversationId, cwd, read }, context) => {
      if (sandboxes === undefined) return undefined;
      const assignment = await read.snapshot(SandboxAssignment, conversationId, context);
      if (assignment?.id === undefined) return undefined;
      const git = assignment.github === true ? config.workItems?.git : undefined;
      const token = git === undefined ? "" : await workGitToken(git);
      return new SandboxExecutionEnv(
        sandboxes(assignment.id, assignment.kind),
        cwd,
        git !== undefined
          ? {
              GH_TOKEN: token,
              // Nimbus's git reads these; the container's git asks gh, through the credential helper.
              GIT_USERNAME: git.username,
              GIT_TOKEN: token,
              ...(config.repo === undefined ? {} : { GH_REPO: config.repo }),
            }
          : {},
      );
    },
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configureMain(tx, conversation.id)
        : undefined,
  };
  return {
    options,
    workItems,
    supervisor,
    sessionTitles,
    personChats,
    workItemDeps,
    mainModel: defaultAgent.model,
    workerModel,
    mainTools: agentOf(ROOT_CONVERSATION_ID).tools.map((tool) => tool.name),
    chatTools: computerAgent.tools.map((tool) => tool.name),
    mainThinking: defaultAgent.thinkingLevel,
    upgradeIdleWorker: coding.upgradeIdle,
    spend,
    configureMain,
    mcp,
    mcpPort,
    secrets,
  };
}
