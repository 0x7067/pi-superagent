import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  AgentDoc,
  type ConversationId,
  defineExtension,
  type Extension,
  LiveDoc,
  type ToolRegistration,
  type Tx,
  wrapTool,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { imageGuardHooks } from "./image-guard.ts";
import { emptyAnswerHooks } from "./empty-answer.ts";
import { outputCapHooks } from "./output-cap.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";

const readTool = createReadTool();
const otherCodingTools: readonly ToolRegistration[] = [
  createWriteTool(),
  createEditTool(),
  createBashTool({
    // The production sandbox adopts a command under its stable call key when Durable replays it.
    replay: "safe",
    executionEnvironment: ({ env, conversationId, callId }) =>
      env instanceof SandboxExecutionEnv ? env.forCall(`${conversationId}-${callId}`) : env,
  }),
];
const codingTools = [readTool, ...otherCodingTools];
const codingExtension = defineExtension({
  name: "coding",
  tools: codingTools,
  // A worker's conversation can carry a person's image, from a request handed on from the chat: check it, too.
  hooks: [...imageGuardHooks, ...outputCapHooks, ...emptyAnswerHooks],
});

const scriptRead = wrapTool(readTool, () => ({
  ...createReadTool({ structuredTextDiagnostics: true }),
  callers: ["tools"],
}));

export type WorkerAgent = {
  readonly extensions: readonly Extension[];
  readonly tools: readonly ToolRegistration[];
  /** Under code mode, a worker's model is offered its scripts, not the shell and file tools they call. */
  readonly modelTools?: { readonly remove: readonly ToolRegistration[] };
};

/**
 * Who calls the shell and file tools under code mode. A worker's model writes scripts that call them. A conversation a
 * person talks to also calls them itself: a call the approvals gate asks the person about parks only when the model
 * makes it, since a script's nested call cannot wait for an answer.
 */
export type CodingCallers = "scripts" | "model-and-scripts";

/** The tools a script calls that a worker's model is not offered under code mode. */
const SCRIPT_TOOLS = otherCodingTools;

/**
 * The coding tools of workers and subagents. `approvals`, when given, is selected after a role's own extensions, so its
 * gate runs last.
 */
export function createWorkerCoding(sandbox?: CodemodeSandboxBase, approvals?: Extension) {
  const code =
    sandbox === undefined ? undefined : createCodemodeExtension({ sandbox, models: false });
  const codemode =
    code === undefined
      ? undefined
      : defineExtension({
          ...code,
          // Keep visibility in the installed extension, not in pi.agent. An older deployment ignores this extension
          // and can still offer the original coding tools directly. Reading is the scripts' alone; bash, write and
          // edit stay the model's too, because a call the approvals gate asks the person about parks only when the
          // model makes it: a script's nested call cannot wait for an answer.
          wraps: [scriptRead],
        });

  const tools = [...(codemode?.tools ?? []), ...codingTools];
  const extensions = codemode === undefined ? [codingExtension] : [codingExtension, codemode];

  return {
    extensions,
    agent(
      roleExtensions: readonly Extension[],
      controls: readonly ToolRegistration[],
      callers: CodingCallers = "scripts",
    ): WorkerAgent {
      return {
        extensions: [
          ...extensions,
          ...roleExtensions,
          ...(approvals === undefined ? [] : [approvals]),
        ],
        tools: [...tools, ...controls],
        ...(codemode !== undefined && callers === "scripts"
          ? { modelTools: { remove: SCRIPT_TOOLS } }
          : {}),
      };
    },
    async upgradeIdle(tx: Tx, id: ConversationId): Promise<void> {
      if (codemode === undefined) return;
      const agent = await tx.doc(AgentDoc, id);
      // Only existing coding workers are eligible. In-flight direct calls still resolve against their old toolset;
      // work items switch on their next request, and subagents finish the turn they already started.
      if (
        !Array.isArray(agent.extensions) ||
        !agent.extensions.includes(codingExtension.name) ||
        agent.extensions.includes(codemode.name) ||
        !Array.isArray(agent.tools) ||
        (await tx.doc(LiveDoc, id)).run !== undefined
      )
        return;
      agent.extensions.push(codemode.name);
      agent.tools.unshift(...(codemode.tools ?? []).map((tool) => tool.name));
      agent.modelTools = { remove: SCRIPT_TOOLS.map((tool) => tool.name) };
    },
  };
}

export type WorkerCoding = ReturnType<typeof createWorkerCoding>;
