import type { ConversationId, RunFailure } from "@earendil-works/pi-durable";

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

export const rowFailed = (live: { readonly runFailure?: Pick<RunFailure, "reason"> } | undefined) =>
  live?.runFailure !== undefined && !PERSON_ENDED.has(live.runFailure.reason);

/**
 * The failed state each row last told clients, so a change of `pi.live`, which commits often while a run streams,
 * sends a row only when its failed state turns.
 */
export class FailedRows {
  readonly #failed = new Map<ConversationId, boolean>();

  /** Records what a row says now; true when that differs from what clients were last told. */
  turned(conversationId: ConversationId, failed: boolean): boolean {
    const was = this.#failed.get(conversationId) ?? false;
    this.#failed.set(conversationId, failed);
    return was !== failed;
  }
}
