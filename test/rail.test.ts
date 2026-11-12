import { describe, expect, it } from "vitest";
import { railKeyAction, SHEET_QUERY } from "../src/client/rail.ts";

describe("work sheet keys", () => {
  it("closes the open sheet with Escape", () => {
    expect(railKeyAction("Escape", true)).toBe("close");
  });

  it("leaves Escape alone when the sheet is closed", () => {
    expect(railKeyAction("Escape", false)).toBe("ignore");
  });

  it("ignores other keys", () => {
    expect(railKeyAction("Enter", true)).toBe("ignore");
    expect(railKeyAction("Tab", true)).toBe("ignore");
  });

  it("makes a sheet below 60rem, the same width the stylesheet uses", () => {
    expect(SHEET_QUERY).toBe("(width < 60rem)");
  });
});
