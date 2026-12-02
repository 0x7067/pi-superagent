import type { Wake } from "@earendil-works/pi-durable";

const HEARTBEAT_MS = 60_000;
const DELETION_RETRY_MS = 1_000;

type AlarmStorage = Pick<DurableObjectStorage, "getAlarm" | "setAlarm" | "deleteAlarm">;

type AlarmState = {
  readonly isOpen: () => boolean;
  readonly canApplyPendingDeletion: (wake: Wake) => boolean;
  readonly now?: () => number;
};

export class SessionAlarm {
  readonly #storage: AlarmStorage;
  readonly #state: AlarmState;
  readonly #now: () => number;
  #writes: Promise<void> = Promise.resolve();

  constructor(storage: AlarmStorage, state: AlarmState) {
    this.#storage = storage;
    this.#state = state;
    this.#now = state.now ?? (() => Date.now());
  }

  /** Preserve an earlier alarm and give a failed workspace open another chance to recover. */
  ensureRecoveryWake(): Promise<void> {
    return this.#enqueue(async () => {
      const fallback = this.#now() + HEARTBEAT_MS;
      const current = await this.#storage.getAlarm();
      if (this.#state.isOpen() && (current === null || current > fallback))
        await this.#storage.setAlarm(fallback);
    });
  }

  /** Give work a recovery heartbeat without waiting for Durable's post-commit onWake. */
  armWorkRecovery(wake: Wake): Promise<void> {
    return this.arm({ ...wake, active: true });
  }

  /** Write the earliest of the durable sleep, work heartbeat, and an idle deletion retry. */
  arm(wake: Wake): Promise<void> {
    return this.#enqueue(async () => {
      const heartbeat = wake.active ? this.#now() + HEARTBEAT_MS : undefined;
      const deletion = this.#state.canApplyPendingDeletion(wake)
        ? this.#now() + DELETION_RETRY_MS
        : undefined;
      const at = [heartbeat, wake.at, deletion]
        .filter((candidate): candidate is number => candidate !== undefined)
        .reduce<number | undefined>(
          (earliest, candidate) =>
            earliest === undefined || candidate < earliest ? candidate : earliest,
          undefined,
        );
      if (at === undefined) await this.#storage.deleteAlarm();
      else await this.#storage.setAlarm(at);
    });
  }

  /** Wait for in-flight I/O after sealing the workspace, before its erasure deletes the alarm. */
  settled(): Promise<void> {
    return this.#writes;
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    if (!this.#state.isOpen()) return Promise.resolve();
    // Cloudflare gives each object one alarm. Recheck admission when a queued writer gets it.
    const write = this.#writes.then(() => (this.#state.isOpen() ? operation() : undefined));
    this.#writes = write.catch(() => undefined);
    return write;
  }
}
