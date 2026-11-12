import type { ConnectionStatus, WorkItemSummary } from "../protocol.ts";

// A done item is a pull request ready for a person's review, so it waits like a failure does.
const waiting = new Set<WorkItemSummary["status"]>(["needs-human", "failed", "proposed", "done"]);
const moving = new Set<WorkItemSummary["status"]>(["running", "queued"]);

/** The one sentence that opens the page: what waits for a person. Nothing to say yields `undefined`. */
export function bottomLine(
  workItems: readonly WorkItemSummary[],
  status: ConnectionStatus,
): string | undefined {
  if (status === "failed") return "Connection lost. This page may be out of date.";
  const waits = workItems.filter((item) => waiting.has(item.status)).length;
  const motion = workItems.filter((item) => moving.has(item.status)).length;
  if (waits > 0) {
    const sentence = waits === 1 ? "1 item waits for you." : `${waits} items wait for you.`;
    return motion > 0 ? `${sentence} ${motion} in motion.` : sentence;
  }
  return motion > 0 ? `Nothing waits for you. ${motion} in motion.` : undefined;
}
