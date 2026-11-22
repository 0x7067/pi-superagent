import type { Message } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ASK_TOOL_NAME } from "./approvals.ts";
import { REPLY_TOOL_NAME } from "./protocol.ts";

/**
 * The scripted model a verification deployment runs with no model key (`MAIN_MODEL=faux/reply`): pi-ai's faux provider,
 * answering every person's message by replying through `reply` beside a working note, then ending the turn with closing
 * words. A message that says `Ask me <question>` asks that question with `ask` first, and replies with what the call
 * returned. It drives the deployed reply and question paths end to end without a model's cost or variance. Only a deployment's
 * `MAIN_MODEL` selects it; the models a person chooses from never list it.
 */
export const FAUX_PROVIDER = "faux";

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

export function fauxModels(): Models {
  const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: "reply" }] });
  // Every answer queues the next one, so the script never runs out.
  const step: FauxResponseStep = (context) => {
    faux.appendResponses([step]);
    const last = context.messages.findLast((message) => (message.role as string) !== "system");
    if (last?.role === "toolResult" && last.toolName === ASK_TOOL_NAME)
      return fauxAssistantMessage(
        [fauxToolCall(REPLY_TOOL_NAME, { message: `Faux reply to the answer: ${textOf(last)}` })],
        { stopReason: "toolUse" },
      );
    if (last?.role === "toolResult")
      return fauxAssistantMessage([
        fauxText(last.toolName === REPLY_TOOL_NAME ? "Replied; nothing else to do." : "Done."),
      ]);
    const said = last === undefined ? "" : textOf(last).trim();
    const line = said.split("\n").at(-1) ?? said;
    const question = /^ask me:?\s+(.+)$/iu.exec(line)?.[1];
    if (question !== undefined)
      return fauxAssistantMessage([fauxToolCall(ASK_TOOL_NAME, { question })], {
        stopReason: "toolUse",
      });
    return fauxAssistantMessage(
      [
        fauxText(`Working note: the person asked "${line}".`),
        fauxToolCall(REPLY_TOOL_NAME, { message: `Faux reply to: ${line}` }),
      ],
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses([step]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
