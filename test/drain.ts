import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";

/**
 * Resolves once the harness has nothing left that can run: every conversation is idle and every task has ended or
 * sleeps until the clock moves. It waits on the tasks themselves, so no time passes for its own sake.
 */
export async function drain(harness: Harness): Promise<void> {
  const context = BACKGROUND_CONTEXT;
  for (;;) {
    await harness.waitForIdle(context);
    const active: TaskId[] = [];
    let cursor: Parameters<Parameters<Parameters<Harness["commit"]>[0]>[0]["scanTasks"]>[2];
    do {
      const page = await harness.commit((tx) => tx.scanTasks({}, 200, cursor), context);
      for (const task of page.items) {
        if (task.state.status !== "terminal" && task.state.status !== "sleeping")
          active.push(task.id);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (active.length === 0) return;
    // A task may go to sleep instead of ending, so look again at its next stored change as well.
    await Promise.race([
      Promise.all(active.map((id) => harness.waitForTask(id, context))),
      new Promise<void>((resolve) => {
        const observation = harness.observeCommits({
          advance: () => {
            observation.detach();
            resolve();
          },
          end: () => resolve(),
        });
      }),
    ]);
  }
}
