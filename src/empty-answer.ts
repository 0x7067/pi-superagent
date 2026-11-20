import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { GenerationTask, hook, type HookApi } from "@earendil-works/pi-durable";

/**
 * A model can end a turn with reasoning alone: no words for the person and no tool call. The provider reports a normal
 * stop, pi-durable stores it as the answer, and the person reads nothing at all. The verify run saw deepseek-v4.1-flash
 * on OpenRouter do it four times in one chat ("Let me use the read tool directly", then nothing). Such a turn is asked
 * once to answer: a run that still has nothing to say after that ends as it is, so the nudge can never loop.
 */
export const EMPTY_ANSWER_NUDGE =
  "Your last turn ended with no words for the person and no tool call, so they saw nothing. Carry on: call the tool " +
  "you meant to call, or answer them.";

/** Whether an answer gives the person nothing: no text that is not blank, and no tool call. */
export function isEmptyAnswer(answer: AssistantMessage): boolean {
  return !answer.content.some(
    (part) => part.type === "toolCall" || (part.type === "text" && part.text.trim() !== ""),
  );
}

/** The text of the newest message a person, or the nudge, put into the conversation. */
async function lastUserText(
  api: Pick<HookApi, "entries">,
  context: Context,
): Promise<string | undefined> {
  // Newest first: the run's own entries come before anything older.
  const page = await api.entries({}, 20, undefined, context);
  for (const entry of page.items) {
    const user = entry.model?.findLast((message) => message.role === "user");
    if (user === undefined) continue;
    return typeof user.content === "string"
      ? user.content
      : user.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  }
  return undefined;
}

export const emptyAnswerHooks = [
  hook(GenerationTask, {
    onYield: async (answer, api, context) => {
      if (!isEmptyAnswer(answer)) return undefined;
      // Once per request: an empty answer to the nudge itself ends the run as it is. The transcript is the record, so a
      // replay after a crash reads the same and never nudges twice.
      if ((await lastUserText(api, context)) === EMPTY_ANSWER_NUDGE) return undefined;
      return { continue: EMPTY_ANSWER_NUDGE };
    },
  }),
];
