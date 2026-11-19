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
import { arr, lit, obj, str, union } from "@earendil-works/pi-schema";
import { imageGuardHooks } from "./image-guard.ts";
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

const readTool = createReadTool();
const otherCodingTools: readonly ToolRegistration[] = [
  createWriteTool(),
  createEditTool(),
  restartSafeBash(),
];
const codingTools = [readTool, ...otherCodingTools];
const codingExtension = defineExtension({
  name: "coding",
  tools: codingTools,
  // A worker's conversation can carry a person's image, from a request handed on from the chat: check it, too.
  hooks: imageGuardHooks,
});

/** Code Mode receives structured output, not diagnostics. Keep pagination notices with the text they describe. */
const scriptRead = wrapTool(readTool, (tool) => ({
  ...tool,
  callers: ["tools"],
  description:
    `${tool.description} Text results have a text field and a diagnostics array. ` +
    "Check diagnostics for a continuation offset before treating a read as complete. Pass an image result to image().",
  structuredOutputSchema: union([
    obj({ type: lit("text"), text: str(), diagnostics: arr(str()) }),
    obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
  ]),
  async execute(args, api, context) {
    const result = await tool.execute(args, api, context);
    return typeof result.structuredOutput === "string"
      ? {
          ...result,
          structuredOutput: {
            type: "text",
            text: result.structuredOutput,
            diagnostics: (result.diagnostics ?? []).map(({ message }) => message),
          },
        }
      : result;
  },
}));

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
          wraps: [
            scriptRead,
            ...otherCodingTools.map((tool) =>
              wrapTool(tool, (original) => ({ ...original, callers: ["tools"] })),
            ),
          ],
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
