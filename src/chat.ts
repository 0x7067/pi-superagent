import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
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
  AgentDoc,
  type AgentState,
  configure,
  createRegistry,
  defineExtension,
  type Harness,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type HarnessOptions,
  type ModelRef,
  type Tx,
  type ConversationId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  answersBackgroundTurn,
  ASK_TOOL_NAME,
  createApprovals,
  OUTWARD,
  selectApprovals,
} from "./approvals.ts";
import { createWorkflows } from "./workflows.ts";
import {
  type BotExtensionsRegistry,
  botExtensionsRegistry,
  type ExtensionRunner,
} from "./extensions.ts";
import type { GitHubPort } from "./github/client.ts";
import { fetchUrlTool } from "./fetch.ts";
import { createGroupExtension } from "./group.ts";
import { createTemplateExtension, type TemplateStore } from "./templates.ts";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  connectorOutward,
  createConnectorExtension,
  type Credentials,
  type FetchLike,
  readSigners,
  signingFetch,
  type TokenSource,
} from "./connectors.ts";
import { CATALOG } from "./catalog.ts";
import { oauthTokens } from "./oauth.ts";
import {
  computerMcpFetch,
  type McpPort,
  type McpRegistry,
  mcpOutward,
  mcpRegistry,
  sdkMcpPort,
} from "./mcp.ts";
import { type SecretBox, secretBox } from "./secrets.ts";
import { createVaultExtension } from "./vault.ts";
import { createHandoffExtension } from "./handoff.ts";
import { createGhTool, createGhRunner } from "./github/gh.ts";
import { imageGuardHooks } from "./image-guard.ts";
import { emptyAnswerHooks } from "./empty-answer.ts";
import { outputCapHooks } from "./output-cap.ts";
import { modelRef } from "./model-ref.ts";
import { createSpendWatch, type SpendPort, type SpendWatch } from "./model-spend.ts";
import { conversationLifecycle, type ConversationLifecycle } from "./conversation-lifecycle.ts";
import { createWorkerCoding, type WorkerCoding } from "./coding.ts";
import { assignComputer, type ComputerUse, computerExtension, computerId } from "./computer.ts";
import type { Laptops } from "./laptop/hub.ts";
import { createLaptopExtension } from "./laptop/tools.ts";
import { skillsExtension, skillTools } from "./skills.ts";
import { createPagesExtension, type PageStore } from "./pages.ts";
import { type BrowserToolsOptions, createBrowserExtension, loginBrowser } from "./browser.ts";
import { guardExtension } from "./guard.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";
import type { SandboxProvider } from "./sandbox/port.ts";
import { DeliverScheduledInstruction } from "./schedule.ts";
import { createTriggerExtension, SendTriggerBatch, triggerPath } from "./triggers.ts";
import { createSupervisorExtension, type SupervisorExtension } from "./supervisor.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";
import { createSubagentExtensions, SandboxAssignment, THINKING_LEVEL } from "./subagents.ts";
import {
  createSessionTitleExtension,
  type SessionTitles,
  type SessionTitlePort,
} from "./session-title.ts";
import { type BotAgent, createPersonChatTitles, type PersonChatTitles } from "./person-chat.ts";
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
import {
  createEmailExtension,
  type EmailSender,
  emailOutward,
  triggerEmailAddress,
} from "./email.ts";
import { personOfTurn } from "./prompt-identity.ts";
import { replyTool } from "./reply.ts";
import { createSlackExtension, SLACK_THREAD_TOOLS } from "./slack.ts";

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

export const DEFAULT_MAX_SUBAGENTS = 3;

export type AgentConfig = {
  readonly conversations?: ConversationLifecycle;
  /** Where bot templates are kept (src/templates.ts); without it a bot can neither share nor import one. */
  readonly templates?: TemplateStore;
  readonly models?: Models;
  /** Model of the main chat agent. */
  readonly mainModel: ModelRef;
  /** Model of subagents. */
  readonly workerModel: ModelRef;
  readonly maxSubagents: number;
  /** Prefix of every sandbox id, unique to the session. */
  readonly sessionKey: string;
  /** Where subagent tools run; without it subagents have no files or shell. */
  readonly sandboxes: SandboxProvider | undefined;
  /** The workspace's browser, beside its computer; without it the computer has none. */
  readonly browser?: BrowserToolsOptions;
  /**
   * The person's own machines connected to the workspace (ADR 0003), which every bot may use beside the cloud computer
   * and no subagent does; absent, none is ever connected.
   */
  readonly laptops?: Laptops;
  /** Where worker scripts run, separate from the coding tools' workspace. */
  readonly codemodeSandbox?: CodemodeSandboxBase;
  /** Minimum time between progress reports delivered per subagent. */
  readonly progressThrottleMs?: number;
  /** The GitHub connector of a workspace that serves a repository: what the `gh` tool reads through. */
  readonly github?: GitHubPort;
  /** `owner/name` of the served repository; absent in a workspace without one. */
  readonly repo?: string;
  /**
   * Whether the served repository is the one this deployment is built from, so the prompt may call it the agent's own
   * code. The session of a repository the deployment served before does not, and a person's workspace serves none.
   */
  readonly servesOwnCode?: boolean;
  /** The session list that keeps the title the agent gives the session; without it a session keeps none. */
  readonly sessionTitles?: SessionTitlePort;
  /** The commit the deployed Worker runs, as `/api/sessions` reports it; empty when its build has no tag. */
  readonly version?: string;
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
  /**
   * Where a bot's use of the workspace's computer is recorded (a turn of a conversation that runs on it), so the
   * supervisor reads its disk only after one. Absent, it never reads it.
   */
  readonly computerUse?: ComputerUse;
  /** The Worker's own network for connected apps and MCP servers; tests pass a stub. */
  readonly fetch?: FetchLike;
  /** How the session reaches MCP servers; absent, the MCP SDK over {@link fetch}, signed by the connectors. */
  readonly mcp?: McpPort;
  /** Where the extensions bots write run (src/extensions.ts); absent, a bot loads none. */
  readonly extensionRunner?: ExtensionRunner;
};

export type StoredAgentRole =
  | { readonly kind: "main" | "slack" | "worker" | "fork" }
  | {
      readonly kind: "template";
      readonly template: BotAgent;
      readonly extensionTools: readonly string[];
    };

export type Agent = {
  readonly options: HarnessOptions;
  /**
   * Names of the tools the main conversation and every chat a person starts get: the main agent's, with the
   * workspace's computer where there is one.
   */
  readonly mainTools: readonly string[];
  /** The session's supervisor: one durable task that looks at the work in code, and the session starts it. */
  readonly supervisor: SupervisorExtension;
  readonly upgradeIdleWorker: WorkerCoding["upgradeIdle"];
  /** The session's model spend: the one check every model call passes, and what it stops. */
  readonly spend: SpendWatch;
  /** Gives the main conversation the agent this session's new conversations start with. */
  configureMain(tx: Tx, conversationId?: ConversationId): Promise<void>;
  /**
   * Gives a Slack thread's conversation the agent a Slack thread runs (src/slack.ts): the hook that posts its answers
   * into the thread, and only the tools that reach nothing of the workspace's own (`SLACK_THREAD_TOOLS`).
   */
  configureSlackThread(tx: Tx, conversationId: ConversationId): Promise<void>;
  /** Gives a bot the agent its template names (src/templates.ts), on the workspace's computer as every bot is. */
  configureBot(tx: Tx, conversationId: ConversationId, agent: BotAgent): Promise<void>;
  /** Upgrades a saved conversation's configuration for its role before any work resumes. */
  refreshStoredAgent(tx: Tx, conversationId: ConversationId, role: StoredAgentRole): Promise<void>;
  /** Names the session after its first request, once. */
  readonly sessionTitles: SessionTitles;
  /** Names a chat a person started after its first message, once. */
  readonly personChats: PersonChatTitles;
  /** The workspace's MCP servers in the registry: replaced in place when the list changes. */
  readonly mcp: McpRegistry;
  /** The extensions the workspace's bots wrote and their person approved, in the registry (src/extensions.ts). */
  readonly botExtensions: BotExtensionsRegistry;
  /** How the session reaches MCP servers. */
  readonly mcpPort: () => McpPort;
  /** The box the workspace's credentials are sealed in. */
  readonly secrets: SecretBox;
  /** The OAuth accounts' tokens, refreshed on use, one refresh per account at a time. */
  readonly tokens: TokenSource;
};

export function createChatHarnessOptions(config: Partial<AgentConfig> = {}): HarnessOptions {
  return createAgent(config).options;
}

/** Application-owned, platform-independent agent composition. */
export function createAgent(config: Partial<AgentConfig> = {}): Agent {
  const sandboxes = config.sandboxes;
  const workerModel = config.workerModel ?? modelRef();
  const sessionKey = config.sessionKey ?? "session";
  // What the code that starts a model turn reads, and what the one config read of every decision feeds.
  const spend = createSpendWatch(config.spend, config.spendClock);
  // The gate every conversation passes last. Who is in a run is read through the session's Harness: a hook reads only
  // documents, and the submissions of a run are not one. Without a Harness nobody is, and an approval expires.
  // A routine's run, an email or a fired trigger is background work, whoever's identity it carries.
  const person = async (conversationId: ConversationId, context: Context) => {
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
  };
  // The person's own machines: their tools ask at the gate for every call, reads included.
  const laptop = createLaptopExtension(() => config.laptops);
  const approvals = createApprovals({
    person,
    outward: { ...emailOutward, ...connectorOutward, ...mcpOutward, ...laptop.outward },
  });
  const coding = createWorkerCoding(config.codemodeSandbox, approvals.extension);
  // Skill workflows (src/workflows.ts) run on code mode, read-only against the same outward tools the gate knows.
  const workflows =
    config.codemodeSandbox === undefined
      ? undefined
      : createWorkflows({
          sandbox: config.codemodeSandbox,
          outward: { ...OUTWARD, ...emailOutward, ...connectorOutward, ...mcpOutward },
        });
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
    coding.agent,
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
    configure: (tx, id, agent) => configureBot(tx, id, agent),
    check: (agent) => checkBotAgent(agent),
    tools: (agent) => botTools(agent),
    extensionOf: (tool) =>
      mainAgent.extensions.find((each) => each.tools?.some(({ name }) => name === tool))?.name,
  });
  const email = createEmailExtension({
    harness: sessionHarness,
    ...(config.sendEmail === undefined ? {} : { send: config.sendEmail }),
  });
  const changeScheduleTool = createChangeScheduleTool(sessionHarness);
  const triggers = createTriggerExtension({
    url: config.triggerUrl ?? ((id) => triggerPath(id)),
    emailAddress: triggerEmailAddress,
  });
  const deployedVersionExtension = defineExtension({
    name: "deployed-version",
    tools: [versionTool],
  });
  // Connected apps, MCP servers and the vault (docs/adr/0001-bots.md): every bot's, with credentials the Worker holds
  // and adds on the way out, never on the computer and never in a model's context.
  const secrets = config.secrets ?? secretBox(undefined, sessionKey);
  const network: FetchLike = config.fetch ?? ((request) => fetch(request));
  // The Session's documents, reached once its Harness is open: the tokens are read and refreshed there.
  const harnessNow = () => {
    const harness = sessionHarness();
    if (harness === undefined) throw new Error("The workspace is not open yet");
    return harness;
  };
  const tokens = oauthTokens({
    harness: {
      commit: (work, context) => harnessNow().commit(work, context),
      snapshot: ((token: never, context: never) =>
        harnessNow().snapshot(token, context)) as Harness["snapshot"],
    },
    box: secrets,
    catalog: CATALOG,
    fetch: network,
    context: BACKGROUND_CONTEXT,
  });
  const credentials: Credentials = { box: secrets, tokens };
  const connectors = createConnectorExtension({
    box: () => secrets,
    tokens: () => tokens,
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
  const browserPort = config.browser?.browser;
  const vault = createVaultExtension({
    box: () => secrets,
    // `use_login` fills a login into the workspace's browser, on the screen of the bot that asks (src/browser.ts).
    ...(browserPort === undefined ? {} : { browser: (bot) => loginBrowser(browserPort, bot) }),
  });
  const toolSearch = createToolSearchExtension();
  let sdkPort: McpPort | undefined;
  // A server on the workspace's computer (http://localhost:<port>) is reached over its binding; any other is signed,
  // with the account a tool's call names, or the app's default.
  const mcpFetch = (account?: string, sent?: Set<string>) =>
    computerMcpFetch(
      () => sandboxes?.(computerId(sessionKey)).servers,
      signingFetch(
        async () => {
          const harness = sessionHarness();
          return harness === undefined ? [] : readSigners(harness, BACKGROUND_CONTEXT);
        },
        credentials,
        config.fetch,
        account,
        sent,
      ),
    );
  const mcpPort = (): McpPort => config.mcp ?? (sdkPort ??= sdkMcpPort(mcpFetch(), mcpFetch));
  // The GitHub connector's read path: one read-only gh command line through the Worker, with the bot's token kept
  // here. Only a workspace that serves a repository has it; elsewhere there is nothing for it to read.
  const stateTools =
    config.github === undefined || config.repo === undefined
      ? []
      : [createGhTool(createGhRunner({ api: config.github.api, repo: config.repo }))];
  const repositoryStateExtension = defineExtension({
    name: "repository-state",
    tools: [...stateTools],
  });
  const computerUse = config.computerUse;
  const supervisor = createSupervisorExtension({
    ...(config.harness === undefined ? {} : { harness: config.harness }),
    spend,
    ...(sandboxes === undefined || computerUse === undefined
      ? {}
      : {
          computer: {
            used: () => computerUse.take(),
            port: () => sandboxes(computerId(sessionKey)),
          },
        }),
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
      replyTool,
      nothingToReportTool,
      searchHistoryTool,
      fetchUrlTool,
    ],
    // This conversation is where a person's images arrive: each one is checked before a request carries it. A routine
    // that comes due while the session may not spend waits on the gate the session's other own work reads.
    hooks: [
      ...imageGuardHooks,
      ...outputCapHooks,
      ...emptyAnswerHooks,
      hook(DeliverScheduledInstruction, { due: () => spend.work() }),
      // A trigger's batch whose window ended waits on the same gate before it starts the bot's run.
      hook(SendTriggerBatch, { due: () => spend.work() }),
    ],
    sections: [
      section(
        "preamble",
        () =>
          "You are a concise assistant. User messages may begin with a display name in brackets; treat it as speaker attribution.",
        { tag: false },
      ),
      // The agent serves the repository it is made of: saying so lets it answer what it can do from its own files.
      // Only that workspace says it: another repository, or none, is not the agent's code.
      ...(config.servesOwnCode === true
        ? [
            section(
              "self",
              () =>
                `The repository this session serves${config.repo === undefined ? "" : `, ${config.repo},`} is your own ` +
                "code: your tools, your extensions and this prompt are files in it, and the Worker you run in is that " +
                `repository's deployment, whose commit ${DEPLOYED_VERSION_TOOL_NAME} reports. When someone asks what you ` +
                "can do, read those files before you call a capability unavailable.",
              { tag: false },
            ),
          ]
        : []),
      // The person reads the bot's replies, not its session (src/reply.ts), as DeepSeek's prompts/replies.md delivers.
      // A question goes through `ask` where the conversation has it (src/approvals.ts), as DeepSeek's attention reply
      // carries one structured question; a Slack thread has no `ask` and puts its question in a reply.
      section(
        "reply",
        ({ agent }) =>
          "A person reads only what you send with `reply`. Everything else you write, beside a tool call or at the end " +
          "of a turn, is your working notes, kept for inspecting the work and not shown as a message. Answer a person " +
          "with `reply`: confirm a request once when the work will take a while, then reply with the result, " +
          (agent.tools.some(({ name }) => name === ASK_TOOL_NAME)
            ? "or why you could not finish. When you need their decision or a fact only they have, ask it with " +
              "`ask`: one concrete question, which waits for their answer. "
            : "the one decision you need from them, or why you could not finish. ") +
          "Put the whole message in the reply, since your notes do not reach them.",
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
          "message: carry it out exactly as written, including when it says to stay silent. Check silently, with no " +
          "progress narration. When the condition to speak holds, tell the person with `reply`; when it does not, " +
          "end the check by calling `nothing_to_report` on its own, with no reply. A scheduled check reaches a " +
          "person only when it has something to tell them.",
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
  registry.install(laptop.extension);
  const slack = createSlackExtension({
    box: () => secrets,
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
  registry.install(slack);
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
  // Installed with no approved extension; the session installs it again with the approved ones once its storage is open.
  const botExtensions = botExtensionsRegistry({
    registry,
    runner: () => config.extensionRunner,
    person,
  });
  registry.install(subagents.parent);
  for (const extension of coding.extensions) registry.install(extension);
  if (workflows !== undefined) registry.install(workflows.extension);
  registry.install(subagents.worker);
  registry.install(subagents.guard);
  registry.install(approvals.extension);
  const lifecycle =
    config.conversations === undefined ? undefined : conversationLifecycle(config.conversations);
  if (lifecycle !== undefined) registry.install(lifecycle.extension);
  // The workspace's computer (ADR 0001): every conversation a person talks to, the main one included in every
  // workspace, runs the coding tools, behind the guard, on one sandbox the session keeps. Without sandboxes there is no
  // computer, and the tools could only fail.
  const hasComputer = sandboxes !== undefined;
  // Skills are files on the computer: a conversation without one has nowhere to keep or read them.
  // Pages and results are published from the computer's files, so they come with it.
  const computer = coding.agent(
    [
      guardExtension,
      computerExtension,
      skillsExtension,
      pages.extension,
      ...(workflows === undefined ? [] : [workflows.extension]),
    ],
    [...skillTools, ...pages.tools, ...(workflows === undefined ? [] : [workflows.tool])],
    "model-and-scripts",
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
    botExtensions.extension(),
    email.extension,
    groups.extension,
    templates.extension,
    sessionTitles.extension,
    personChats.extension,
    deployedVersionExtension,
    repositoryStateExtension,
    laptop.extension,
    subagents.parent,
    ...(lifecycle === undefined ? [] : [lifecycle.extension]),
  ];
  // The computer's browser half, a container of its own the bots share (src/browser.ts).
  const browserParts =
    browser === undefined
      ? { extensions: [], tools: [] }
      : { extensions: [browser.extension], tools: browser.tools };
  const defaultAgent = {
    model: config.mainModel ?? modelRef(),
    thinkingLevel: THINKING_LEVEL,
    extensions: [...mainExtensions, approvals.extension],
    tools: [
      scheduleTool,
      listSchedulesTool,
      cancelScheduleTool,
      changeScheduleTool,
      pauseScheduleTool,
      resumeScheduleTool,
      replyTool,
      approvals.ask,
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
      approvals.tool,
      botExtensions.tool,
    ],
  };
  // The tools whose declarations change while the workspace runs, last: the MCP servers' as they are installed, a bot's
  // approved extensions', then the laptops', whose description lists the machines connected now. pi-durable re-declares
  // a changed tool at the end of the list, so with these last a machine that connects or leaves re-declares the four
  // laptop tools, not all of them.
  const changingTools = (extensionTools: readonly ToolRegistration[] = []) => [
    ...mcp.tools(),
    ...extensionTools,
    ...laptop.tools,
  ];
  /** The main agent on the workspace's computer: every conversation a person talks to. */
  const mainAgent = hasComputer
    ? {
        ...defaultAgent,
        // The browser comes before the computer's extensions, which end with the approvals gate (createWorkerCoding).
        extensions: [...mainExtensions, ...browserParts.extensions, ...computer.extensions],
        tools: [...defaultAgent.tools, ...computer.tools, ...browserParts.tools],
      }
    : defaultAgent;
  /** A conversation a person talks to: the main agent, on the workspace's computer. */
  const configureMain = async (
    tx: Tx,
    id: ConversationId = ROOT_CONVERSATION_ID,
  ): Promise<void> => {
    // Every bot gets the MCP servers' tools as they are installed now; a change of the list enables its new ones. A bot
    // keeps the tools of the extensions its person approved for it.
    await configure(tx, id, {
      ...mainAgent,
      tools: [...mainAgent.tools, ...changingTools(await botExtensions.toolsOf(tx, id))],
    });
    if (hasComputer) await assignComputer(tx, id, sessionKey);
  };
  // What a template cannot take from a bot: the chat's reply, sections and hooks, the workspace's apps, the computer's
  // guard, and the approvals gate with its question and rules, which every bot passes last.
  const keptExtensions = new Set([
    chatExtension.name,
    mcp.extension().name,
    botExtensions.extension().name,
    guardExtension.name,
    approvals.extension.name,
    // Every bot may use the person's machines, whatever its template names (ADR 0003).
    laptop.extension.name,
    // The hook that keeps a skill's workflow read-only goes wherever its hidden tool can.
    ...(workflows === undefined ? [] : [workflows.extension.name]),
  ]);
  const keptTools = new Set([
    replyTool.name,
    nothingToReportTool.name,
    approvals.ask.name,
    approvals.tool.name,
    botExtensions.tool.name,
    ...(workflows === undefined ? [] : [workflows.tool.name]),
  ]);
  /**
   * The agent a template gives a bot, as pi-durable stores it: the main agent narrowed to the extensions and tools the
   * template names, in the main agent's order, with the workspace's apps' tools as every bot has them, and the
   * template's model and instructions.
   */
  const botAgent = (agent: BotAgent, extensionTools: readonly ToolRegistration[] = []) => {
    const named = (list: readonly string[] | undefined, name: string, kept: Set<string>) =>
      list === undefined || kept.has(name) || list.includes(name);
    return {
      model: agent.model === undefined ? mainAgent.model : modelRef(agent.model),
      extensions: mainAgent.extensions.filter(({ name }) =>
        named(agent.extensions, name, keptExtensions),
      ),
      // Every bot may use the person's machines, whatever its template names (ADR 0003).
      tools: [
        ...mainAgent.tools.filter(({ name }) => named(agent.tools, name, keptTools)),
        ...changingTools(extensionTools),
      ],
      instructions: agent.instructions,
    };
  };
  /**
   * The tools a bot with this agent can use, as pi-durable resolves the stored agent: the tools its selected extensions
   * bring, narrowed to the ones its tool list names. A tool named without the extension that brings it is not one.
   */
  const botTools = (agent: BotAgent): string[] => {
    const { extensions, tools } = botAgent(agent);
    const brought = new Set(
      extensions.flatMap((each) => (each.tools ?? []).map(({ name }) => name)),
    );
    return tools.map(({ name }) => name).filter((name) => brought.has(name));
  };
  const configureBot = async (tx: Tx, id: ConversationId, agent: BotAgent): Promise<void> => {
    const { instructions, ...chosen } = botAgent(agent, await botExtensions.toolsOf(tx, id));
    await configure(tx, id, {
      ...chosen,
      thinkingLevel: mainAgent.thinkingLevel,
      instructions: instructions ?? null,
    });
    if (hasComputer) await assignComputer(tx, id, sessionKey);
  };
  /** Why a bot agent a bot shares or imports is not one this workspace runs, or undefined when it is. */
  const checkBotAgent = (agent: BotAgent): string | undefined => {
    const unknown = (given: readonly string[] | undefined, own: readonly { name: string }[]) =>
      given?.filter((name) => !own.some((each) => each.name === name)) ?? [];
    const extensions = unknown(agent.extensions, [...mainAgent.extensions, mcp.extension()]);
    if (extensions.length > 0)
      return `this workspace has no extension named ${extensions.join(", ")}`;
    const tools = unknown(agent.tools, [...mainAgent.tools, ...changingTools()]);
    if (tools.length > 0) return `this workspace has no tool named ${tools.join(", ")}`;
    if (agent.model !== undefined) {
      const { provider, modelId } = modelRef(agent.model);
      // The deployment's catalog: a model it lists is one it can address, whether or not its key is set.
      if ((config.models ?? models).getModel(provider, modelId) === undefined)
        return `this deployment runs no model ${agent.model}`;
    }
    return undefined;
  };
  const runsBotAgent = (
    stored: AgentState,
    agent: BotAgent,
    extensionTools: readonly string[] = [],
  ): boolean => {
    const wanted = botAgent(agent);
    const tools = new Set([...wanted.tools.map(({ name }) => name), ...extensionTools]);
    const extensions = wanted.extensions.map(({ name }) => name);
    return (
      stored.model?.provider === wanted.model.provider &&
      stored.model.modelId === wanted.model.modelId &&
      stored.instructions === wanted.instructions &&
      // In order: the gate is selected last.
      Array.isArray(stored.extensions) &&
      stored.extensions.join("\n") === extensions.join("\n") &&
      // As a set: a tool a template left out is one to take away, and one it names is one to add.
      Array.isArray(stored.tools) &&
      stored.tools.length === tools.size &&
      stored.tools.every((name) => tools.has(name))
    );
  };
  /**
   * A Slack thread speaks with people outside the workspace, whose words are never its person's permission: it gets
   * the main agent's model and the chat's own sections, the hook that posts its answers, the gate last, and only the
   * tools that reach nothing of the workspace's own. No computer, browser, files, logins, connected apps, MCP servers,
   * memory, history search, schedules, handoffs or email: each would hand a Slack reader the workspace's private data
   * or act as its person. Widening this waits on a decision about who in Slack may ask (README "Slack").
   */
  const slackTools = [replyTool, nothingToReportTool, fetchUrlTool].filter((tool) =>
    SLACK_THREAD_TOOLS.includes(tool.name),
  );
  const slackExtensions = [chatExtension, slack, approvals.extension];
  const configureSlackThread = async (tx: Tx, id: ConversationId): Promise<void> => {
    await configure(tx, id, {
      model: defaultAgent.model,
      thinkingLevel: defaultAgent.thinkingLevel,
      extensions: slackExtensions,
      tools: slackTools,
    });
  };
  // With the laptop tools, so a conversation stored before them gains them when the session next starts.
  const mainTools = [...mainAgent.tools, ...laptop.tools].map((tool) => tool.name);
  const mainExtensionNames = mainAgent.extensions.map((extension) => extension.name);
  const slackToolNames = slackTools.map((tool) => tool.name);
  const slackExtensionNames = slackExtensions.map((extension) => extension.name);
  const covers = (
    saved: AgentState["tools"] | AgentState["extensions"],
    required: readonly string[],
  ) => Array.isArray(saved) && required.every((name) => saved.includes(name));
  const refreshStoredAgent: Agent["refreshStoredAgent"] = async (tx, id, role) => {
    if (role.kind === "worker" || role.kind === "fork") {
      await coding.upgradeIdle(tx, id);
      // Older workers and forks pass the gate from their next call.
      await selectApprovals(tx, id);
      // A fork keeps the model copied from its parent when it was made.
      if (role.kind === "fork") return;
      const { model } = await tx.doc(AgentDoc, id);
      if (model !== undefined && model.provider !== workerModel.provider)
        await configure(tx, id, { model: workerModel });
      return;
    }
    const stored = await tx.doc(AgentDoc, id);
    if (role.kind === "template") {
      if (!runsBotAgent(stored, role.template, role.extensionTools))
        await configureBot(tx, id, role.template);
      return;
    }
    const sameModel =
      stored.model?.provider === defaultAgent.model.provider &&
      stored.model.modelId === defaultAgent.model.modelId;
    if (role.kind === "slack") {
      const { tools, extensions } = stored;
      const sameTools =
        Array.isArray(tools) &&
        tools.length === slackToolNames.length &&
        covers(tools, slackToolNames);
      const sameExtensions =
        Array.isArray(extensions) &&
        extensions.length === slackExtensionNames.length &&
        slackExtensionNames.every((name, index) => extensions[index] === name);
      if (!sameModel || !sameTools || !sameExtensions) await configureSlackThread(tx, id);
      return;
    }
    const sameThinkingLevel =
      id !== ROOT_CONVERSATION_ID || stored.thinkingLevel === defaultAgent.thinkingLevel;
    if (
      !sameModel ||
      !sameThinkingLevel ||
      !covers(stored.tools, mainTools) ||
      !covers(stored.extensions, mainExtensionNames)
    )
      await configureMain(tx, id);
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
      // A Linux sandbox was deleted with its class: a record that still names one has no environment.
      if (assignment?.id === undefined || assignment.kind === "linux") return undefined;
      if (assignment.id === computerId(sessionKey)) computerUse?.mark();
      // No credential is put in a command's environment: a sandbox is readable by everything that runs on it.
      return new SandboxExecutionEnv(sandboxes(assignment.id), cwd, {});
    },
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configureMain(tx, conversation.id)
        : undefined,
  };
  return {
    options,
    supervisor,
    sessionTitles,
    personChats,
    mainTools,
    upgradeIdleWorker: coding.upgradeIdle,
    spend,
    configureMain,
    configureSlackThread,
    configureBot,
    refreshStoredAgent,
    mcp,
    botExtensions,
    mcpPort,
    secrets,
    tokens,
  };
}
