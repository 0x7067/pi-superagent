import type { ConnectionStatus, WorkItemSummary } from "../protocol.ts";

const WAITING = new Set<WorkItemSummary["status"]>(["needs-human", "failed", "proposed", "done"]);
const MOVING = new Set<WorkItemSummary["status"]>(["running", "queued"]);

export type BottomLineTone = "waiting" | "calm" | "lost";

export interface BottomLineCounts {
  readonly waiting: number;
  readonly moving: number;
}

export const countWork = (workItems: readonly WorkItemSummary[]): BottomLineCounts => ({
  waiting: workItems.filter(({ status }) => WAITING.has(status)).length,
  moving: workItems.filter(({ status }) => MOVING.has(status)).length,
});

/** The one sentence that opens the session page: what waits for a person, or nothing at all. */
export function bottomLine(
  workItems: readonly WorkItemSummary[],
  status: ConnectionStatus,
): string | undefined {
  if (status === "failed") return "Connection lost. This page may be out of date.";
  const { waiting, moving } = countWork(workItems);
  if (waiting >= 1) {
    const head = waiting === 1 ? "1 item waits for you." : `${waiting} items wait for you.`;
    return moving >= 1 ? `${head} ${moving} in motion.` : head;
  }
  if (moving >= 1) return `Nothing waits for you. ${moving} in motion.`;
  return undefined;
}

/** Gold only when something waits for a person; a lost connection has its own tone. */
export function bottomLineTone(
  workItems: readonly WorkItemSummary[],
  status: ConnectionStatus,
): BottomLineTone {
  if (status === "failed") return "lost";
  return countWork(workItems).waiting >= 1 ? "waiting" : "calm";
}
