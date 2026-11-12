import type { ConversationSummary, WorkItemSummary, WorkStatus } from "../protocol.ts";

export type WorkGroupKey = "waits" | "motion" | "chat" | "settled";

export type WorkRow =
  | {
      readonly kind: "conversation";
      readonly conversation: ConversationSummary;
      readonly workItem?: WorkItemSummary;
    }
  | { readonly kind: "proposal"; readonly workItem: WorkItemSummary };

export interface WorkGroup {
  readonly key: WorkGroupKey;
  readonly title: string;
  readonly rows: readonly WorkRow[];
}

// Inside a group the order is who is blocked longest on a person: a question, a failure, a result, a proposal.
const WAITING_ORDER: readonly WorkStatus[] = ["needs-human", "failed", "done", "proposed"];
const MOTION_ORDER: readonly WorkStatus[] = ["running", "queued"];

const rank = (order: readonly WorkStatus[], status: WorkStatus): number => order.indexOf(status);

/**
 * Work by who it waits on: what waits for a person, work in motion, plain conversations, settled work.
 * Empty groups are left out. A proposal has no conversation of its own and appears among what waits.
 */
export function groupWork(
  conversations: readonly ConversationSummary[],
  workItems: readonly WorkItemSummary[],
): readonly WorkGroup[] {
  const byConversation = new Map(
    workItems
      .filter(({ status }) => status !== "proposed")
      .map((item) => [item.conversationId, item]),
  );
  const waits: WorkRow[] = [];
  const motion: WorkRow[] = [];
  const chat: WorkRow[] = [];
  const settled: WorkRow[] = [];

  for (const conversation of conversations) {
    const workItem = byConversation.get(conversation.id);
    const row: WorkRow = { kind: "conversation", conversation, workItem };
    if (workItem === undefined) chat.push(row);
    else if (rank(WAITING_ORDER, workItem.status) >= 0) waits.push(row);
    else if (rank(MOTION_ORDER, workItem.status) >= 0) motion.push(row);
    else settled.push(row);
  }
  for (const workItem of workItems) {
    if (workItem.status === "proposed") waits.push({ kind: "proposal", workItem });
  }

  const statusOf = (row: WorkRow): WorkStatus =>
    row.kind === "proposal" ? row.workItem.status : (row.workItem?.status ?? "closed");
  const sorted = (rows: WorkRow[], order: readonly WorkStatus[]): WorkRow[] =>
    rows
      .map((row, index) => ({ row, index }))
      .sort(
        (left, right) =>
          rank(order, statusOf(left.row)) - rank(order, statusOf(right.row)) ||
          left.index - right.index,
      )
      .map(({ row }) => row);

  const groups: readonly WorkGroup[] = [
    { key: "waits", title: "Waits for you", rows: sorted(waits, WAITING_ORDER) },
    { key: "motion", title: "In motion", rows: sorted(motion, MOTION_ORDER) },
    { key: "chat", title: "Conversations", rows: chat },
    { key: "settled", title: "Settled", rows: settled },
  ];
  return groups.filter(({ rows }) => rows.length > 0);
}
