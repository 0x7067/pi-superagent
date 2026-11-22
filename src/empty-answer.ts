import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type Cursor,
  type EntryRecord,
  GenerationTask,
  hook,
  type HookApi,
  LiveDoc,
  UserEntry,
} from "@earendil-works/pi-durable";

import { EMPTY_ANSWER_NUDGE } from "./protocol.ts";
import { ownReplies } from "./reply.ts";

export { EMPTY_ANSWER_NUDGE };

/**
 * A model can end a turn with reasoning alone: no words for the person and no tool call. The provider reports a normal
 * stop, pi-durable stores it as the answer, and the person reads nothing at all. The verify run saw deepseek-v4.1-flash
 * on OpenRouter do it four times in one chat ("Let me use the read tool directly", then nothing). Such a turn is asked
 * once per run to answer: a run that has nothing to say again ends as it is, so the nudge can never loop.
 */

/** Whether an answer gives the person nothing: no text that is not blank, and no tool call. */
export function isEmptyAnswer(answer: AssistantMessage): boolean {
  return !answer.content.some(
    (part) => part.type === "toolCall" || (part.type === "text" && part.text.trim() !== ""),
  );
}

/** Whether an entry is the nudge: the user message `onYield` appended, which carries exactly its words. */
export function isEmptyAnswerNudge(entry: EntryRecord): boolean {
  const user = UserEntry.is(entry) ? entry.model?.[0] : undefined;
  if (user?.role !== "user") return false;
  const text =
    typeof user.content === "string"
      ? user.content
      : user.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return text === EMPTY_ANSWER_NUDGE;
}

/**
 * Whether the current run was nudged already, or reached the person with a reply (src/reply.ts) and so has nothing left
 * to say: an entry from the run's first one (`LiveRun.first`) on is the nudge or a reply. Entries never change, so this
 * reads the same after a compaction and in a replay after a crash. A run that records no first entry (a continue that
 * placed nothing and called no tool yet) counts as nudged: its bound cannot be read.
 */
async function runWasNudgedOrReplied(
  api: Pick<HookApi, "conversationId" | "entries" | "snapshot">,
  context: Context,
): Promise<boolean> {
  const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
  if (first === undefined) return true;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId: first }, 50, cursor, context);
    if (page.items.some(isEmptyAnswerNudge) || ownReplies(page.items).length > 0) return true;
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

export const emptyAnswerHooks = [
  hook(GenerationTask, {
    onYield: async (answer, api, context) => {
      if (!isEmptyAnswer(answer)) return undefined;
      // Once per run: pi-durable starts a run's turn count over at every continuation, so a second nudge in the same
      // run could repeat without end. Any later empty answer of the run ends it as it is, and so does a run whose reply
      // already reached the person.
      if (await runWasNudgedOrReplied(api, context)) return undefined;
      return { continue: EMPTY_ANSWER_NUDGE };
    },
  }),
];
