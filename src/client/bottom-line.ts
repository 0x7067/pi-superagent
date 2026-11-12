import type { ConnectionStatus, WorkItemSummary, WorkStatus } from "../protocol.ts";

/** Work that waits on a person: a question, a failure, a proposal to start, a result to review. */
const WAITING: ReadonlySet<WorkStatus> = new Set(["needs-human", "failed", "proposed", "done"]);
const MOVING: ReadonlySet<WorkStatus> = new Set(["running", "queued"]);

export const countWaiting = (workItems: readonly WorkItemSummary[]): number =>
  workItems.filter(({ status }) => WAITING.has(status)).length;

/** Whether an item's status puts it ahead of the rest: it is the one place gold is allowed. */
export const waitsForPerson = (status: WorkStatus): boolean => WAITING.has(status);

/** The one sentence a session opens with: what waits for a person, or nothing at all. */
export function bottomLine(
  workItems: readonly WorkItemSummary[],
  status: ConnectionStatus,
): string | undefined {
  if (status === "failed") return "Connection lost. This page may be out of date.";
  const waiting = countWaiting(workItems);
  const moving = workItems.filter((item) => MOVING.has(item.status)).length;
  if (waiting >= 1) {
    const head = waiting === 1 ? "1 item waits for you." : `${waiting} items wait for you.`;
    return moving >= 1 ? `${head} ${moving} in motion.` : head;
  }
  if (moving >= 1) return `Nothing waits for you. ${moving} in motion.`;
  return undefined;
}

export type BottomLineTone = "waiting" | "calm" | "lost";

/** How the sentence is drawn. Only a session with waiting work gets the gold plate. */
export function bottomLineTone(
  workItems: readonly WorkItemSummary[],
  status: ConnectionStatus,
): BottomLineTone {
  if (status === "failed") return "lost";
  return countWaiting(workItems) >= 1 ? "waiting" : "calm";
}
