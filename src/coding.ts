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
import { emptyAnswerHooks } from "./empty-answer.ts";
import { outputCapHooks } from "./output-cap.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";

const readTool = createReadTool();
const bashTool = createBashTool();
const sandboxBash = {
  ...bashTool,
  // The production sandbox adopts a command under its stable call key when Durable replays it.
  replay: "safe",
  execute(args, api, context) {
    const { env, conversationId, callId } = api;
    return bashTool.execute(
      args,
      env instanceof SandboxExecutionEnv
        ? { ...api, env: env.forCall(`${conversationId}-${callId}`) }
        : api,
      context,
    );
  },
} satisfies typeof bashTool;
const otherCodingTools: readonly ToolRegistration[] = [
  createWriteTool(),
  createEditTool(),
  sandboxBash,
];
const codingTools = [readTool, ...otherCodingTools];
const codingExtension = defineExtension({
  name: "coding",
  tools: codingTools,
  // A worker's conversation can carry a person's image, from a request handed on from the chat: check it, too.
  hooks: [...imageGuardHooks, ...outputCapHooks, ...emptyAnswerHooks],
});

const scriptRead = wrapTool(readTool, (original) => ({
  ...original,
  description:
    "Read a text file or image (jpg, png, gif, webp). Text results carry text and diagnostics, " +
    "including continuation offsets. Use offset/limit to continue. Pass an image result to image().",
  callers: ["tools"],
  structuredOutputSchema: union([
    obj({ type: lit("text"), text: str(), diagnostics: arr(str()) }),
    obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
  ]),
  async execute(args, api, context) {
    const result = await original.execute(args, api, context);
    if (typeof result.structuredOutput !== "string") return result;
    return {
      ...result,
      structuredOutput: {
        type: "text",
        text: result.structuredOutput,
        diagnostics: (result.diagnostics ?? []).map(({ message }) => message),
      },
    };
  },
}));

export type WorkerAgent = {
  readonly extensions: readonly Extension[];
  readonly tools: readonly ToolRegistration[];
};

/**
 * Who calls the shell and file tools under code mode. A worker's model writes scripts that call them. A conversation a
 * person talks to also calls them itself: a call the approvals gate asks the person about parks only when the model
 * makes it, since a script's nested call cannot wait for an answer.
 */
export type CodingCallers = "scripts" | "model-and-scripts";

/** The extension that gives the shell and file tools back to the model of a conversation a person talks to. */
export const CODING_DIRECT_EXTENSION = "coding-direct";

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
          // and can still offer the original coding tools directly.
          wraps: [
            scriptRead,
            ...otherCodingTools.map((tool) =>
              wrapTool(tool, (original) => ({ ...original, callers: ["tools"] })),
            ),
          ],
        });

  const tools = [...(codemode?.tools ?? []), ...codingTools];
  // Selected after code mode by a conversation whose model calls the shell and file tools itself: it gives them back
  // to the model. Like code mode's own wraps, it lives in the installed extension, so a deployment without it offers
  // what it always did.
  const direct =
    codemode === undefined
      ? undefined
      : defineExtension({
          name: CODING_DIRECT_EXTENSION,
          wraps: otherCodingTools.map((tool) =>
            wrapTool(tool, (scripted) => ({ ...scripted, callers: ["model", "tools"] })),
          ),
        });
  const extensions =
    codemode === undefined || direct === undefined
      ? [codingExtension]
      : [codingExtension, codemode, direct];

  return {
    extensions,
    agent(
      roleExtensions: readonly Extension[],
      controls: readonly ToolRegistration[],
      callers: CodingCallers = "scripts",
    ): WorkerAgent {
      return {
        extensions: [
          ...extensions.filter(
            (extension) => extension !== direct || callers === "model-and-scripts",
          ),
          ...roleExtensions,
          ...(approvals === undefined ? [] : [approvals]),
        ],
        tools: [...tools, ...controls],
      };
    },
    async upgradeIdle(tx: Tx, id: ConversationId): Promise<void> {
      if (codemode === undefined) return;
      const agent = await tx.doc(AgentDoc, id);
      // Only existing coding workers are eligible. In-flight direct calls still resolve against their old toolset, and
      // subagents finish the turn they already started.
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
