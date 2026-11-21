import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "vitest";
import { createSpendWatch, MUTE_CHECK_MS, type SpendState } from "../src/model-spend.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Wednesday 2026-11-18, 12:00 UTC: the week began on Monday 2026-11-16 and resets on Monday 2026-11-23. */
const WEDNESDAY = Date.parse("2026-11-18T12:00:00.000Z");
const NEXT_MONDAY = Date.parse("2026-11-23T00:00:00.000Z");

/** A model access whose every answer costs `usd`, as a provider bills it. */
const billing = (usd: number): Models =>
  ({
    getAuth: () => undefined,
    completeSimple: async () =>
      ({
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        provider: "faux",
        model: "faux-1",
        api: "faux",
        stopReason: "stop",
        timestamp: 0,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usd },
        },
      }) satisfies AssistantMessage,
  }) as unknown as Models;

/** A watch on a clock the test moves, recording what it saved and every line a person would read. */
function watched(options: { usd: number; state?: SpendState }) {
  let at = WEDNESDAY;
  const lines: string[] = [];
  const saved: SpendState[] = [];
  const watch = createSpendWatch(
    {
      ...(options.state === undefined ? {} : { state: options.state }),
      save: (state) => saved.push(state),
      say: (line) => lines.push(line),
    },
    () => at,
  );
  const models = watch.models(billing(options.usd));
  return {
    watch,
    lines,
    saved,
    /** One answered model call, billed at the watch's price. */
    answer: () => models.completeSimple({} as never, { messages: [] }),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe("the workspace's weekly pool", () => {
  it("counts the week's spend across days, stops the work when the pool is used up and says so once", async () => {
    const w = watched({ usd: 6 });
    w.watch.pool(20);
    await w.answer();
    w.advance(DAY_MS);
    await w.answer();
    expect(w.watch.spend()).toBeUndefined();
    expect(w.watch.usage()).toEqual({ usedUsd: 12, poolUsd: 20, resetAt: NEXT_MONDAY });

    // A day with no daily ceiling crosses the week's pool: the work waits until the week resets.
    w.advance(DAY_MS);
    await w.answer();
    await w.answer();
    expect(w.watch.spend()).toEqual({ until: NEXT_MONDAY });
    // Work waiting on it looks again soon, not on Monday: a person may raise the pool meanwhile.
    expect(w.watch.work()).toEqual({ until: WEDNESDAY + 2 * DAY_MS + MUTE_CHECK_MS });
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]).toContain("$24 of $20");
    expect(w.lines[0]).toContain("2026-11-23");

    // The day turning over does not lift a pool pause; the week turning over does, and the week starts from nothing.
    w.advance(DAY_MS);
    expect(w.watch.spend()).toEqual({ until: NEXT_MONDAY });
    w.advance(NEXT_MONDAY - (WEDNESDAY + 3 * DAY_MS));
    expect(w.watch.spend()).toBeUndefined();
    expect(w.watch.usage()).toEqual({
      usedUsd: 0,
      poolUsd: 20,
      resetAt: NEXT_MONDAY + 7 * DAY_MS,
    });
    expect(w.lines).toHaveLength(1);
  });

  it("lifts its pause when a person raises the pool or clears it, and stops the work at once when it is lowered under the week's spend", async () => {
    const w = watched({ usd: 10 });
    await w.answer();
    await w.answer();
    // No pool: nothing stops the spend, and the week is still counted.
    expect(w.watch.spend()).toBeUndefined();
    expect(w.watch.usage()).toEqual({ usedUsd: 20, resetAt: NEXT_MONDAY });

    w.watch.pool(15);
    expect(w.watch.spend()).toEqual({ until: NEXT_MONDAY });
    expect(w.lines).toHaveLength(1);

    w.watch.pool(50);
    expect(w.watch.work()).toBeUndefined();
    w.watch.pool(15);
    expect(w.watch.spend()).toEqual({ until: NEXT_MONDAY });
    // The same week's condition was already said.
    expect(w.lines).toHaveLength(1);
    w.watch.pool(undefined);
    expect(w.watch.work()).toBeUndefined();
    expect(w.watch.usage()).toEqual({ usedUsd: 20, resetAt: NEXT_MONDAY });
  });

  it("has the work waiting on a used-up pool or ceiling look again soon, so a person who raises it does not wait for the reset", async () => {
    const w = watched({ usd: 10 });
    w.watch.pool(15);
    await w.answer();
    await w.answer();
    // A subagent sleeps until `work().until` and asks again then: never for the rest of the week.
    const waiting = w.watch.work();
    expect(waiting).toEqual({ until: WEDNESDAY + MUTE_CHECK_MS });
    w.watch.pool(50);
    w.advance(waiting!.until - WEDNESDAY);
    expect(w.watch.work()).toBeUndefined();

    // The same for the day's ceiling, whose pause otherwise lasts until midnight.
    w.watch.configure({ maxDailySpend: 15 } as never);
    expect(w.watch.work()).toEqual({ until: waiting!.until + MUTE_CHECK_MS });
    w.watch.configure({ maxDailySpend: 100 } as never);
    expect(w.watch.work()).toBeUndefined();
  });

  it("keeps the daily ceiling beside the pool: the day's pause ends at midnight while the week still has room", async () => {
    const w = watched({ usd: 10 });
    w.watch.pool(100);
    w.watch.configure({ maxDailySpend: 15 } as never);
    await w.answer();
    await w.answer();
    const midnight = Date.parse("2026-11-19T00:00:00.000Z");
    expect(w.watch.spend()).toEqual({ until: midnight });
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]).toContain("maxDailySpend");
    w.advance(midnight - WEDNESDAY);
    expect(w.watch.spend()).toBeUndefined();
    expect(w.watch.usage().usedUsd).toBe(20);
  });

  it("carries the week's spend over a restart, and counts this week's day an older record kept", async () => {
    const before = watched({ usd: 7 });
    before.watch.pool(10);
    await before.answer();
    const after = watched({ usd: 7, state: before.saved.at(-1)! });
    after.watch.pool(10);
    await after.answer();
    expect(after.watch.spend()).toEqual({ until: NEXT_MONDAY });

    // A record from before the pool existed has only the day: that day is this week's, so it counts.
    const older = watched({ usd: 1, state: { day: "2026-11-18", usd: 9 } });
    older.watch.pool(10);
    await older.answer();
    expect(older.watch.spend()).toEqual({ until: NEXT_MONDAY });
    // A day from last week does not.
    const stale = watched({ usd: 1, state: { day: "2026-11-13", usd: 9 } });
    stale.watch.pool(10);
    await stale.answer();
    expect(stale.watch.usage().usedUsd).toBe(1);
  });
});
