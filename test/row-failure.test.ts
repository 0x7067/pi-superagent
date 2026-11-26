import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { FailedRows, rowFailed } from "../src/row-failure.ts";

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

  it("tells clients only when a row's state turns, however often its live document commits", () => {
    const rows = new FailedRows();
    const [one, two] = [1 as ConversationId, 2 as ConversationId];
    expect(rows.turned(one, false)).toBe(false);
    expect(rows.turned(one, true)).toBe(true);
    expect(rows.turned(one, true)).toBe(false);
    expect(rows.turned(two, true)).toBe(true);
    expect(rows.turned(one, false)).toBe(true);
  });
});
