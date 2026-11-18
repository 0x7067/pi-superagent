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
import { SandboxExecutionEnv } from "./sandbox/env.ts";

/** Reattach to the sandbox's existing command after a session restart instead of starting it twice. */
function restartSafeBash(): ReturnType<typeof createBashTool> {
  const bash = createBashTool();
  return {
    ...bash,
    replay: "safe",
    execute: (args, api, context) =>
      bash.execute(
        args,
        {
          ...api,
          env:
            api.env instanceof SandboxExecutionEnv
              ? api.env.forCall(`${api.conversationId}-${api.callId}`)
              : api.env,
        },
        context,
      ),
  };
}

const codingTools: readonly ToolRegistration[] = [
  createReadTool(),
  createWriteTool(),
  createEditTool(),
  restartSafeBash(),
];
const codingExtension = defineExtension({ name: "coding", tools: codingTools });

export type WorkerAgent = {
  readonly extensions: readonly Extension[];
  readonly tools: readonly ToolRegistration[];
};

export function createWorkerCoding(sandbox?: CodemodeSandboxBase) {
  const code =
    sandbox === undefined ? undefined : createCodemodeExtension({ sandbox, models: false });
  const codemode =
    code === undefined
      ? undefined
      : defineExtension({
          ...code,
          // Keep visibility in the installed extension, not in pi.agent. An older deployment ignores this extension
          // and can still offer the original coding tools directly.
          wraps: codingTools.map((tool) =>
            wrapTool(tool, (original) => ({ ...original, callers: ["tools"] })),
          ),
        });

  const tools = [...(codemode?.tools ?? []), ...codingTools];
  const extensions = codemode === undefined ? [codingExtension] : [codingExtension, codemode];

  return {
    extensions,
    agent(
      roleExtensions: readonly Extension[],
      controls: readonly ToolRegistration[],
    ): WorkerAgent {
      return { extensions: [...extensions, ...roleExtensions], tools: [...tools, ...controls] };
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
    },
  };
}

export type WorkerCoding = ReturnType<typeof createWorkerCoding>;
