import { describe, expect, it } from "vitest";
import { conversationFromLink } from "../src/client/conversation-link.ts";

describe("conversationFromLink", () => {
  it("accepts a positive whole number", () => {
    expect(conversationFromLink("2")).toBe(2);
    expect(conversationFromLink("007")).toBe(7);
    expect(conversationFromLink(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses anything else", () => {
    for (const value of [
      null,
      "",
      "0",
      "-1",
      "1.5",
      "2abc",
      " 2",
      "1e3",
      "٣",
      String(Number.MAX_SAFE_INTEGER + 2),
    ]) {
      expect(conversationFromLink(value)).toBeUndefined();
    }
  });
});
