import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  LiveDoc,
  type SettledSubmissionRecord,
  type Submission,
  type TaskRuntime,
} from "@earendil-works/pi-durable";

/**
 * The submission's settled record, or `undefined` once the task waits, durably, for the generation working in the
 * submission's conversation; the phase then returns. A task that awaited the answer in memory stayed running for the
 * whole turn, and every restart of the session in that time cut it off without progress, until the harness faulted it
 * and left its work standing. A waiting task holds no invocation, so a restart costs it nothing. When the generation
 * ends, the phase runs again: submitting again returns the same submission, by its request id, and it looks again.
 */
export async function settledOrWait<I, S extends { phase: string }, R, H extends object>(
  runtime: TaskRuntime<I, S, R, H>,
  conversationId: ConversationId,
  submission: Submission,
  checkpoint: S,
  context: Context,
): Promise<SettledSubmissionRecord | undefined> {
  let settled: SettledSubmissionRecord | undefined;
  let waiting = false;
  await runtime.commit(async (tx) => {
    // Read in the commit that stores the wait, so an answer that lands between a look and the wait is not missed.
    const record = await tx.submission(submission.id);
    if (record?.status === "done" || record?.status === "unanswered") {
      settled = record;
      return undefined;
    }
    const generation = (await tx.doc(LiveDoc, conversationId)).run?.taskId;
    if (generation === undefined) return undefined;
    waiting = true;
    return { status: "waiting", checkpoint, on: [generation], policy: "allSettled" };
  }, context);
  if (settled !== undefined || waiting) return settled;
  // Admitted while no run holds the conversation: the run that places it starts in the same commit, so this is rare
  // and short.
  return submission.wait(context);
}
