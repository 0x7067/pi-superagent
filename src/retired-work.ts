import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Cursor, Harness, Storage, TaskId } from "@earendil-works/pi-durable";
import { SandboxAssignment } from "./subagents.ts";

/**
 * What a session keeps of the work items after the coding agent left the core (ADR 0001, "The coding agent is
 * retired"). A session that ran work items before still holds their documents, their tasks and their conversations;
 * none of that code exists any more, so the session retires them as it opens:
 *
 * - every task of a retired kind that is still live is aborted. Its definition is gone, so pi-durable settles it
 *   `orphaned` and runs nothing of it; left alone it would stay blocked on its missing definition for good.
 * - the conversation each stored work item ran in, and the triage conversation, become history: they stay listed and
 *   readable, and a person's message there is refused, as one to any closed conversation is.
 * - a turn still live in one of them, a worker's run that a restart cut off, is aborted, and the inputs queued behind
 *   it are withdrawn: pi-durable would otherwise resume it, with the coding tools and the worker's sandbox, in a
 *   conversation that is history. Both settle `unanswered`, `aborted`.
 * - the documents stay where they are, read by nothing but this. Rewriting them would gain nothing and lose the record
 *   of what was done; a branch or pull request a work item left on GitHub is a person's to finish.
 *
 * Every step is idempotent: a session opened again finds nothing live and every conversation already marked. None of
 * them starts the scheduler: an abort only marks a task, and its abort handler runs once the session resumes, so it
 * runs before any of the work it stops could.
 */

/** The task kinds the work-item machinery defined: its runs, its triage, its deliveries and its hand-back expiry. */
export const RETIRED_TASK_KINDS = [
  "app.work-item-run",
  "app.triage",
  "app.work-item-ack",
  "app.work-item-question",
  "app.work-item-handback-expiry",
] as const;

/** The document the work items were stored in, which nothing defines any more. */
const WORK_ITEMS_KIND = "app.work-items";

/** The statuses of a task that has not ended. */
const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;

const isRecord = (value: JsonValue | undefined): value is { readonly [key: string]: JsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const conversationOf = (value: JsonValue | undefined): ConversationId | undefined =>
  isRecord(value) &&
  typeof value.conversationId === "number" &&
  Number.isSafeInteger(value.conversationId)
    ? (value.conversationId as ConversationId)
    : undefined;

/** What the stored work-item document names: the conversations its items and triage ran in, and their Linux sandboxes. */
export type RetiredWork = {
  readonly conversations: readonly ConversationId[];
  /** The Linux sandboxes the items ran in, which src/linux-erasure.ts destroys. */
  readonly linuxSandboxes: readonly string[];
};

/**
 * What the stored work items name, read from storage before the Harness opens: the document has no definition the
 * Harness could read it through.
 */
export async function retiredWork(storage: Storage, context: Context): Promise<RetiredWork> {
  const page = await storage.scanDocuments(
    { scope: { kind: "session" }, kind: WORK_ITEMS_KIND, at: "current" },
    1,
    undefined,
    context,
  );
  const record = page.items[0];
  if (record === undefined) return { conversations: [], linuxSandboxes: [] };
  const value = (await storage.document(record.id, "current", context))?.value;
  if (!isRecord(value)) return { conversations: [], linuxSandboxes: [] };
  const items = isRecord(value.items) ? Object.values(value.items) : [];
  const found = new Set<ConversationId>();
  for (const item of [...items, value.triage]) {
    const id = conversationOf(item);
    if (id !== undefined) found.add(id);
  }
  const linux = new Set<string>();
  for (const item of items)
    if (isRecord(item) && item.sandbox === "linux" && typeof item.sandboxId === "string")
      linux.add(item.sandboxId);
  return { conversations: [...found], linuxSandboxes: [...linux] };
}

/**
 * Aborts the retired tasks still live, stops the work still live in the retired conversations, and makes those
 * conversations history. Called as the session opens, before anything resumes its scheduler.
 */
export async function retireWorkItems(
  harness: Harness,
  conversations: readonly ConversationId[],
  context: Context,
): Promise<{ readonly aborted: number; readonly stopped: number; readonly closed: number }> {
  const live = await harness.commit(async (tx) => {
    const ids: TaskId[] = [];
    for (const kind of RETIRED_TASK_KINDS)
      for (const status of LIVE_STATUSES) {
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanTasks({ kind, status }, 100, cursor);
          ids.push(...page.items.map((task) => task.id));
          cursor = page.next;
        } while (cursor !== undefined);
      }
    return ids;
  }, context);
  for (const id of live) await harness.abortTask(id, context);
  // What still runs in the retired conversations: inputs that wait are withdrawn before the turn ahead of them is
  // aborted, so its end places none of them; an aborted task takes the work it owns with it.
  const retired = new Set(conversations);
  const { tasks, submissions } = await harness.inspect(context);
  let stopped = 0;
  for (const submission of submissions) {
    if (submission.status !== "queued" || !retired.has(submission.conversationId)) continue;
    if (
      (await harness.abortSubmission(submission.id, context, submission.conversationId)) ===
      "aborted"
    )
      stopped++;
  }
  for (const { record } of tasks) {
    if (record.owner !== undefined || !retired.has(record.conversationId)) continue;
    if (record.abortRequested && record.abortReason === undefined) continue;
    await harness.abortTask(record.id, context);
    stopped++;
  }
  const closed = await harness.commit(async (tx) => {
    let marked = 0;
    for (const id of conversations) {
      if ((await tx.conversation(id)) === undefined) continue;
      const assignment = await tx.doc(SandboxAssignment, id);
      if (assignment.historical === true) continue;
      assignment.historical = true;
      marked++;
    }
    return marked;
  }, context);
  return { aborted: live.length, stopped, closed };
}
