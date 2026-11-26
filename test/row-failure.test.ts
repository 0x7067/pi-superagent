import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { GROUP_RELAY_KIND } from "../src/protocol.ts";
import { describe, expect, it } from "vitest";
import { chatFailed, FailedRows, rowFailed } from "../src/row-failure.ts";

describe("a row's failed state", () => {
  it("is failed for a run that ended without an answer, and not for one the person ended", () => {
    expect(rowFailed(undefined)).toBe(false);
    expect(rowFailed({})).toBe(false);
    expect(rowFailed({ runFailure: { reason: "model_error" } })).toBe(true);
    expect(rowFailed({ runFailure: { reason: "turn_limit" } })).toBe(true);
    expect(rowFailed({ runFailure: { reason: "aborted" } })).toBe(false);
    expect(rowFailed({ runFailure: { reason: "reset" } })).toBe(false);
    expect(rowFailed({ runFailure: { reason: "nothing_to_answer" } })).toBe(false);
  });

  it("is the bot's own chat's failure only when its own chat opened the run, not a group's message", async () => {
    const failure = { reason: "model_error" as const, first: 7 as EntryId };
    const opened = (kind: string) => async () => ({ kind });
    expect(await chatFailed({ runFailure: failure }, opened("pi.user"))).toBe(true);
    expect(await chatFailed({ runFailure: failure }, opened(GROUP_RELAY_KIND))).toBe(false);
    expect(await chatFailed({ runFailure: { reason: "aborted" } }, opened("pi.user"))).toBe(false);
    expect(
      await chatFailed({ runFailure: { reason: "model_error" } }, opened(GROUP_RELAY_KIND)),
    ).toBe(true);
  });

  it("tells clients once after waking, then only when a row's state turns", () => {
    const rows = new FailedRows();
    const [one, two] = [1 as ConversationId, 2 as ConversationId];
    // Since the session woke it has told nothing, so a client that outlived it hears even a clear state once.
    expect(rows.turned(one, false)).toBe(true);
    expect(rows.turned(one, false)).toBe(false);
    expect(rows.turned(one, true)).toBe(true);
    expect(rows.turned(one, true)).toBe(false);
    expect(rows.turned(two, true)).toBe(true);
    expect(rows.turned(one, false)).toBe(true);
  });

  it("tells changes in the order they came, however slowly a failure is read", async () => {
    const rows = new FailedRows();
    const one = 1 as ConversationId;
    const told: boolean[] = [];
    const tell = async (failed: boolean) => {
      told.push(failed);
    };
    // The failure is still being read when the run that clears it lands.
    let read: (failed: boolean) => void = () => undefined;
    const slow = rows.note(one, () => new Promise<boolean>((resolve) => (read = resolve)), tell);
    const fast = rows.note(one, async () => false, tell);
    await Promise.resolve();
    read(true);
    await Promise.all([slow, fast]);
    expect(told).toEqual([true, false]);
  });
});
