import {
  ROOT_CONVERSATION_ID,
  type ConversationSummary,
  type WorkItemSummary,
  type WorkStatus,
} from "../protocol.ts";

export type BoardEntry =
  | {
      readonly kind: "conversation";
      readonly conversation: ConversationSummary;
      readonly workItem?: WorkItemSummary;
    }
  | { readonly kind: "proposal"; readonly proposal: WorkItemSummary };

export type BoardGroupName = "waiting" | "moving" | "conversations" | "settled";

export interface BoardGroup {
  readonly name: BoardGroupName;
  readonly entries: readonly BoardEntry[];
}

/** Within the group that waits, the order a person should look: a question, a failure, a result, a proposal. */
const WAITING_ORDER: readonly WorkStatus[] = ["needs-human", "failed", "done", "proposed"];
const MOVING_ORDER: readonly WorkStatus[] = ["running", "queued"];

const rank = (order: readonly WorkStatus[], status: WorkStatus): number => order.indexOf(status);

/**
 * Work ordered by who it waits on: what waits for a person, then work in motion, then plain
 * conversations, then settled work. Empty groups are left out.
 */
export function groupWork(
  conversations: readonly ConversationSummary[],
  workItems: readonly WorkItemSummary[],
): readonly BoardGroup[] {
  const proposals = workItems.filter(({ status }) => status === "proposed");
  const byConversation = new Map(
    workItems
      .filter(({ status }) => status !== "proposed")
      .map((item) => [item.conversationId, item]),
  );
  const waiting: BoardEntry[] = [];
  const moving: BoardEntry[] = [];
  const plain: BoardEntry[] = [];
  const settled: BoardEntry[] = [];

  for (const conversation of conversations) {
    const workItem = byConversation.get(conversation.id);
    const entry: BoardEntry = { kind: "conversation", conversation, workItem };
    if (workItem === undefined) plain.push(entry);
    else if (workItem.status === "closed") settled.push(entry);
    else if (MOVING_ORDER.includes(workItem.status)) moving.push(entry);
    else waiting.push(entry);
  }

  const statusOf = (entry: BoardEntry, order: readonly WorkStatus[]): number =>
    entry.kind === "proposal"
      ? rank(order, "proposed")
      : rank(order, entry.workItem?.status ?? "closed");
  waiting.push(...proposals.map((proposal): BoardEntry => ({ kind: "proposal", proposal })));
  // Array.prototype.sort is stable, so equal statuses keep the server's order.
  waiting.sort((a, b) => statusOf(a, WAITING_ORDER) - statusOf(b, WAITING_ORDER));
  moving.sort((a, b) => statusOf(a, MOVING_ORDER) - statusOf(b, MOVING_ORDER));
  // The main chat leads the plain conversations.
  plain.sort((a, b) => Number(isRoot(b)) - Number(isRoot(a)));

  const groups: readonly BoardGroup[] = [
    { name: "waiting", entries: waiting },
    { name: "moving", entries: moving },
    { name: "conversations", entries: plain },
    { name: "settled", entries: settled },
  ];
  return groups.filter(({ entries }) => entries.length > 0);
}

const isRoot = (entry: BoardEntry): boolean =>
  entry.kind === "conversation" && entry.conversation.id === ROOT_CONVERSATION_ID;

export const groupTitle: Record<BoardGroupName, string> = {
  waiting: "Waits for you",
  moving: "In motion",
  conversations: "Conversations",
  settled: "Settled",
};
