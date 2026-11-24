import { describe, expect, it } from "vitest";
import { marketplaceListing, readMarketplaceListing } from "../src/marketplace.ts";

describe("xAI marketplace listings", () => {
  it("accepts marketplace listings and Add links and removes tracking", () => {
    expect(marketplaceListing("https://x.ai/bot/marketplace/bots/desk/?ref=home")?.pathname).toBe(
      "/bot/marketplace/bots/desk",
    );
    expect(marketplaceListing("https://x.ai/bot/i2hvaEONDg6_gEF5C9RlK")?.hostname).toBe("x.ai");
    for (const url of [
      "https://x.ai.example.com/bot/marketplace/bots/desk",
      "https://other@x.ai/bot/marketplace/bots/desk",
      "http://x.ai/bot/marketplace/bots/desk",
    ])
      expect(marketplaceListing(url)).toBeUndefined();
  });
  it("imports multiline skill content by byte length and leaves suggested routines inactive", () => {
    const content = "Find café receipts.\nReport totals.";
    const template = {
      id: "desk",
      name: "Expenses",
      addHref: "/bot/a",
      description: "Organize receipts.",
      instructions: "",
      memories: [],
      skills: [{ name: "Weekly report", description: "Review receipts", content: "$a" }],
      routines: [{ name: "Review", summary: "Friday at noon" }],
      integrations: [],
    };
    const row =
      "a:T" +
      new TextEncoder().encode(content).length.toString(16) +
      "," +
      content +
      "b:" +
      JSON.stringify([{ template: template }]) +
      "\n";
    const scripts = [row.slice(0, 9), row.slice(9)]
      .map((chunk) => `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`)
      .join("");
    const bot = readMarketplaceListing(scripts, "desk");
    expect(bot.skills).toEqual([
      { name: "weekly-report", description: "Review receipts", instructions: content },
    ]);
    expect(bot.routines).toEqual([]);
    expect(bot.instructions.join(" ")).toContain("Friday at noon");
    expect(() => readMarketplaceListing(scripts, "other")).toThrow();
  });
});
