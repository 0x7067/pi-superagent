import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Cursor,
  type Harness,
  type Storage,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { SandboxAssignment } from "./subagents.ts";

/** The task kinds the work-item machinery defined: its runs, its triage, its deliveries and its hand-back expiry. */
const RETIRED_TASK_KINDS = [
  "app.work-item-run",
  "app.triage",
  "app.work-item-ack",
  "app.work-item-question",
  "app.work-item-handback-expiry",
] as const;

/** The document the work items were stored in, which nothing defines any more. */
const WORK_ITEMS_KIND = "app.work-items";
const RETIRED_WORK_PURGED = "retired-coding-state-purged";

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

/**
 * The conversations the stored work items and their triage ran in, read from storage before the Harness opens: the
 * document has no definition the Harness could read it through.
 */
async function retiredWorkConversations(
  storage: Pick<Storage, "scanDocuments" | "document">,
  context: Context,
): Promise<ConversationId[]> {
  const page = await storage.scanDocuments(
    { scope: { kind: "session" }, kind: WORK_ITEMS_KIND, at: "current" },
    1,
    undefined,
    context,
  );
  const record = page.items[0];
  if (record === undefined) return [];
  const value = (await storage.document(record.id, "current", context))?.value;
  if (!isRecord(value)) return [];
  const items = isRecord(value.items) ? Object.values(value.items) : [];
  const found = new Set<ConversationId>();
  for (const item of [...items, value.triage]) {
    const id = conversationOf(item);
    if (id !== undefined && id !== ROOT_CONVERSATION_ID) found.add(id);
  }
  return [...found];
}

/** Remove retired work before opening the Harness. A surviving fork keeps its source as closed history. */
export async function purgeRetiredWorkBeforeOpen(
  storage: Pick<
    SqliteStorage,
    "scanDocuments" | "document" | "removeConversationsBeforeOpen" | "purgeDefinitionsBeforeOpen"
  >,
  journal: Pick<DurableObjectStorage, "get" | "put">,
  context: Context,
): Promise<ConversationId[]> {
  if (await journal.get<boolean>(RETIRED_WORK_PURGED)) return [];
  const retired = await retiredWorkConversations(storage, context);
  const retirement = await storage.removeConversationsBeforeOpen(retired, "owned-tree");
  const retainedSources = retired.filter((id) => retirement.kept.some((item) => item.id === id));
  if (retainedSources.length === 0) {
    await storage.purgeDefinitionsBeforeOpen([WORK_ITEMS_KIND], RETIRED_TASK_KINDS);
    await journal.put(RETIRED_WORK_PURGED, true);
  }
  return retainedSources;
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
