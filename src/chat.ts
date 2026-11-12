import { createModels } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { SandboxExecutionEnv } from "./sandbox/env.ts";
import type { SandboxProvider } from "./sandbox/port.ts";
import { DeliverScheduledInstruction } from "./schedule.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";
import { createSubagentExtensions, type ModelRef, SandboxAssignment } from "./subagents.ts";
import { scheduleTool } from "./tools.ts";

const models = createModels();
models.setProvider(openrouterProvider());

export const DEFAULT_MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
export const DEFAULT_MAX_SUBAGENTS = 3;

/** An OpenRouter model id, such as `z-ai/glm-5.3-flash`. */
export const openrouterModel = (modelId: string | undefined): ModelRef => ({
  provider: "openrouter",
  modelId: modelId === undefined || modelId === "" ? DEFAULT_MODEL_ID : modelId,
});

export type AgentConfig = {
  /** Model of the main chat agent. */
  readonly mainModel: ModelRef;
  /** Model of subagents and work items. */
  readonly workerModel: ModelRef;
  readonly maxSubagents: number;
  /** Prefix of every sandbox id, unique to the session. */
  readonly sessionKey: string;
  /** Where subagent tools run; without it subagents have no files or shell. */
  readonly sandboxes: SandboxProvider | undefined;
  /** Minimum time between progress reports delivered per subagent. */
  readonly progressThrottleMs?: number;
};

/** Application-owned, platform-independent agent composition. */
export function createChatHarnessOptions(config: Partial<AgentConfig> = {}): HarnessOptions {
  const sandboxes = config.sandboxes;
  const subagents = createSubagentExtensions({
    workerModel: config.workerModel ?? openrouterModel(undefined),
    maxConcurrent: config.maxSubagents ?? DEFAULT_MAX_SUBAGENTS,
    sessionKey: config.sessionKey ?? "session",
    sandboxes,
    ...(config.progressThrottleMs === undefined
      ? {}
      : { progressThrottleMs: config.progressThrottleMs }),
  });
  const chatExtension = defineExtension({
    name: "chat",
    tasks: [DeliverScheduledInstruction],
    tools: [scheduleTool, searchHistoryTool],
    sections: [
      section(
        "preamble",
        () =>
          "You are a concise assistant. User messages may begin with a display name in brackets; treat it as speaker attribution.",
        { tag: false },
      ),
      section(
        "clock",
        // Minute precision: finer values would append a system-prompt delta on every request.
        () => `Current time: ${new Date().toISOString().slice(0, 16)}Z.`,
        { tag: false },
      ),
    ],
  });
  const registry = createRegistry();
  registry.install(chatExtension);
  registry.install(conversationSearchExtension);
  registry.install(subagents.parent);
  registry.install(subagents.worker);
  registry.install(subagents.guard);
  const defaultAgent = {
    model: config.mainModel ?? openrouterModel(undefined),
    thinkingLevel: "off" as const,
    extensions: [chatExtension, subagents.parent],
    tools: [scheduleTool, searchHistoryTool, ...subagents.parentTools],
  };

  return {
    models,
    registry,
    settings: { extensions: [chatExtension] },
    // A conversation gets an execution environment only once it is assigned a sandbox, as subagents are.
    env: async ({ conversationId, cwd, read }, context) => {
      if (sandboxes === undefined) return undefined;
      const assignment = await read.snapshot(SandboxAssignment, conversationId, context);
      return assignment?.id === undefined
        ? undefined
        : new SandboxExecutionEnv(sandboxes(assignment.id), cwd);
    },
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configure(tx, conversation.id, defaultAgent)
        : undefined,
  };
}
