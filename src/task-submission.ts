import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type InputSubmissionDraft,
  LiveDoc,
  type SettledSubmissionRecord,
  SubmissionSettled,
  type TaskRuntime,
} from "@earendil-works/pi-durable";

type TaskInput = Omit<InputSubmissionDraft, "notify"> & {
  readonly requestId: string;
};

/** Admit an idempotent input and park this phase until Durable settles it. */
export async function submitTaskInput<I, S, R, H extends object>(
  runtime: TaskRuntime<I, S, R, H>,
  conversation: Pick<ConversationHandle, "id" | "submit">,
  input: TaskInput,
  checkpoint: S,
  context: Context,
): Promise<SettledSubmissionRecord | undefined> {
  const key = input.requestId;
  const notify = { taskId: runtime.taskId, key };
  let settled: SettledSubmissionRecord | undefined;
  await runtime.commit(async (tx) => {
    const existing = await tx.submissionByRequest(conversation.id, key);
    if (existing?.type !== "input") {
      await conversation.submit(tx, { ...input, notify });
    } else {
      if (existing.status === "done" || existing.status === "unanswered") {
        settled = existing;
        return undefined;
      }
      // Deduplication preserves a legacy submission's notify field. Follow its conversation's run when one exists.
      if (existing.notify?.taskId !== notify.taskId || existing.notify.key !== key) {
        const generation = (await tx.doc(LiveDoc, conversation.id)).run?.taskId;
        return generation === undefined
          ? { status: "sleeping", checkpoint, until: runtime.now() + 1000 }
          : { status: "waiting", checkpoint, on: [generation], policy: "allSettled" };
      }
    }
    return { status: "sleeping", checkpoint, signals: [SubmissionSettled.key(key)] };
  }, context);
  return settled;
}
