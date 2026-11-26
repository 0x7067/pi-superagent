import type { ConversationId, EntryId, RunFailure } from "@earendil-works/pi-durable";
import { turnOpener } from "./protocol.ts";

/**
 * Whether a bot's row shows that its newest run failed, so the bot waits under Needs you with a red dot until a later
 * run starts (pi-durable removes `pi.live.runFailure` then). A run the person stopped or reset, and one that had
 * nothing to answer, ended as they meant it to: no row asks them about it.
 */
const PERSON_ENDED: ReadonlySet<RunFailure["reason"]> = new Set([
  "aborted",
  "reset",
  "nothing_to_answer",
]);

type Live = { readonly runFailure?: Pick<RunFailure, "reason" | "first"> } | undefined;
type Entry = Parameters<typeof turnOpener>[0];

export const rowFailed = (live: Live) =>
  live?.runFailure !== undefined && !PERSON_ENDED.has(live.runFailure.reason);

/**
 * Whether the failure is the bot's own chat's. A run a group's message opened (`turnOpener`) belongs to the group:
 * the bot's own chat neither shows that turn nor its failure, so its row does not claim it.
 */
export async function chatFailed(
  live: Live,
  entry: (id: EntryId) => Promise<Entry | undefined>,
): Promise<boolean> {
  if (!rowFailed(live)) return false;
  const first = live?.runFailure?.first;
  if (first === undefined) return true;
  const opener = await entry(first);
  return opener === undefined || turnOpener(opener) !== "group";
}

/**
 * The failed state each row last told clients, so a change of `pi.live`, which commits often while a run streams,
 * sends a row only when its failed state turns. A row it has not told since the session woke is told once, so a
 * client that outlived a hibernation hears a failure clear.
 */
export class FailedRows {
  readonly #failed = new Map<ConversationId, boolean>();
  #queue: Promise<void> = Promise.resolve();

  /** Records what a row says now; true when that differs from what clients were last told, or they were told nothing. */
  turned(conversationId: ConversationId, failed: boolean): boolean {
    const was = this.#failed.get(conversationId);
    this.#failed.set(conversationId, failed);
    return was !== failed;
  }

  /**
   * Decides a row's state and tells clients when it turned, one change after another, so a failure read slowly never
   * lands after the run that cleared it.
   */
  note(
    conversationId: ConversationId,
    decide: () => Promise<boolean>,
    tell: (failed: boolean) => Promise<void>,
  ): Promise<void> {
    const step = this.#queue.then(async () => {
      const failed = await decide();
      if (this.turned(conversationId, failed)) await tell(failed);
    });
    this.#queue = step.catch(() => undefined);
    return step;
  }
}
