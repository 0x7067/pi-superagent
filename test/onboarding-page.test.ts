import { describe, expect, it } from "vitest";
import { instanceDirectoryPage, instanceSetupPage } from "../src/onboarding-view.ts";

// The hosted setup page is the person's first impression of the product: it loads, and it consumes the same colour
// roles the workspace does. The generated tokens' values are checked against app.forma in pnpm check
// (scripts/check-onboarding-tokens.mjs); the workerd build inlines no CSS, so this asserts the wiring.
describe("the hosted setup page", () => {
  it("loads", async () => {
    const page = instanceDirectoryPage();
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<!doctype html");
  });

  it("consumes the design's colour roles", async () => {
    const html = await (instanceSetupPage("demo") as Response).text();
    for (const role of [
      "var(--color-paper)",
      "var(--color-panel)",
      "var(--color-accent)",
      "var(--color-focus)",
      "var(--color-fail)",
    ]) {
      expect(html).toContain(role);
    }
  });
});
