import { describe, expect, it } from "vitest";
import { SessionAlarm } from "../src/session/alarm.ts";

describe("the workspace alarm", () => {
  it("drains the active write and skips a queued wake once workspace erasure seals it", async () => {
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writes: number[] = [];
    let open = true;
    const alarm = new SessionAlarm(
      {
        getAlarm: async () => null,
        setAlarm: async (at) => {
          writes.push(Number(at));
          active.resolve();
          await release.promise;
        },
        deleteAlarm: async () => {},
      },
      { isOpen: () => open, canApplyPendingDeletion: () => false },
    );
    const writing = alarm.arm({ active: false, at: 5_000 });
    await active.promise;
    const queued = alarm.arm({ active: false, at: 6_000 });
    open = false;
    // Erasure waits for writes accepted by the open workspace before deleting the alarm.
    let settled = false;
    const drained = alarm.settled().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    await Promise.all([writing, queued, drained]);
    expect(writes).toEqual([5_000]);
    expect(settled).toBe(true);
  });

  it("retains an earlier persisted wake and applies the earliest deadline from the current wake", async () => {
    const now = 100_000;
    let at: number | null = 103_000;
    let pendingDeletion = false;
    const alarm = new SessionAlarm(
      {
        getAlarm: async () => at,
        setAlarm: async (value) => {
          at = Number(value);
        },
        deleteAlarm: async () => {
          at = null;
        },
      },
      {
        isOpen: () => true,
        canApplyPendingDeletion: ({ active }) => pendingDeletion && !active,
        now: () => now,
      },
    );
    await alarm.ensureRecoveryWake();
    expect(at).toBe(103_000);
    await alarm.arm({ active: true, at: 170_000 });
    expect(at).toBe(160_000);
    pendingDeletion = true;
    // Pending work needs a heartbeat even if Durable still reports idle. Keep an earlier sleep,
    // and do not arm the deletion retry until work has actually gone idle again.
    await alarm.armWorkRecovery({ active: false, at: 102_000 });
    expect(at).toBe(102_000);
    await alarm.armWorkRecovery({ active: false });
    expect(at).toBe(160_000);
    await alarm.arm({ active: false, at: 102_000 });
    expect(at).toBe(101_000);
    pendingDeletion = false;
    await alarm.arm({ active: false });
    expect(at).toBeNull();
    await alarm.ensureRecoveryWake();
    expect(at).toBe(160_000);
  });
});
