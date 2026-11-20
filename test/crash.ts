import type { Storage, StorageWrite } from "@earendil-works/pi-durable";

/** One task's committed state in a commit's writes, when the commit carries that task. */
const statesOf = (writes: readonly StorageWrite[], kind: string) =>
  writes.flatMap((write) =>
    write.type === "task" && write.value.kind === kind ? [write.value.state] : [],
  );

/**
 * The phase a **running** task of this kind commits in these writes, when the commit carries its checkpoint. A task
 * that commits a wait or a sleep carries the checkpoint it will resume at, which is not progress in that phase, so
 * only a running state counts.
 */
export function runningPhase(writes: readonly StorageWrite[], kind: string): string | undefined {
  for (const state of statesOf(writes, kind)) {
    if (state.status !== "running") continue;
    const checkpoint: unknown = state.checkpoint;
    if (typeof checkpoint === "object" && checkpoint !== null && "phase" in checkpoint)
      return (checkpoint as { readonly phase: string }).phase;
  }
  return undefined;
}

/** Whether these writes end a task of this kind. */
export function endsTask(writes: readonly StorageWrite[], kind: string): boolean {
  return statesOf(writes, kind).some((state) => state.status === "terminal");
}

/** Whether these writes record a model response: the commit a host that died mid-call never made. */
export function wroteAssistant(writes: readonly StorageWrite[], conversationId?: number): boolean {
  return writes.some(
    (write) =>
      write.type === "entry" &&
      write.value.kind === "pi.assistant" &&
      (conversationId === undefined || write.value.conversationId === conversationId),
  );
}

/** The commit a host dies at: one shape of write, or a task's phase. */
export type Boundary = (writes: readonly StorageWrite[]) => boolean;

export type Crash = {
  /** What every host opens: the first dies at its boundary, the ones a `revive()` starts again at theirs. */
  readonly storage: Storage;
  /** Resolves once the host of this round is gone; immediately, when it already is. */
  died(): Promise<void>;
  /** The storage works again, as a restarted host's does, and the next boundary is the one that kills it. */
  revive(): void;
};

/**
 * A storage that dies at each boundary in turn: the commit that first matches the current one rejects, and every
 * later commit rejects too, as a host that is gone stores nothing more. What it leaves is what a crash leaves: the
 * commits made before the fault are durable, and everything after it is lost, including the record of a step that had
 * already happened outside the host.
 *
 * This is pi-durable's own fault path for a storage error, not a shutdown: the call that hit it rejects, every pending
 * wait rejects with `SessionFailed`, running tasks get their abort signal, and the Harness closes itself without
 * committing anything more. Its documented recovery is to reopen, because "commits are atomic, so the store is
 * consistent", and that is what a restarted host does with the same storage.
 */
export function crashable(inner: Storage, boundaries: readonly Boundary[]): Crash {
  let dead = false;
  let round = 0;
  let gone = Promise.withResolvers<void>();
  const current = (): Boundary | undefined => boundaries[round];
  const storage = new Proxy(inner, {
    get(target, property) {
      // A host that dies takes nothing of the storage with it: the file, or the Durable Object, is still there for the
      // host that opens it next. Closing the harness must not close the test's storage.
      if (property === "close") return async (): Promise<void> => {};
      if (property === "commit") {
        return (
          batches: readonly (readonly StorageWrite[])[],
          receive: Parameters<Storage["commit"]>[1],
          context: Parameters<Storage["commit"]>[2],
        ): ReturnType<Storage["commit"]> => {
          const boundary = dead ? undefined : current();
          if (boundary !== undefined && batches.some((batch) => boundary(batch))) dead = true;
          if (dead) {
            gone.resolve();
            return Promise.reject(new Error("the storage is gone: the host that held it is not"));
          }
          return target.commit(batches, receive, context);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Storage;
  return {
    storage,
    died: () => gone.promise,
    revive: () => {
      dead = false;
      round += 1;
      gone = Promise.withResolvers<void>();
    },
  };
}
