import { describe, expect, it } from "vitest";
import { parseQuotedReply, quotedReply, quotedReplyLine, QUOTE_MARK } from "../src/client/quote.ts";

describe("a quoted reply", () => {
  it("opens the person's message with the marked quote, then their own words", () => {
    const content = quotedReply(
      { author: "Agent", text: "The export needs a cleanup step." },
      "On it.",
    );
    expect(content).toBe("> Quoted from Agent: The export needs a cleanup step.\n\nOn it.");
    expect(content.split("\n\n")).toHaveLength(2);
  });

  it("is the quote alone when the person writes nothing, as with an image", () => {
    expect(quotedReply({ author: "lena", text: "I can take the review." }, "  ")).toBe(
      "> Quoted from lena: I can take the review.",
    );
  });

  it("keeps the author and the excerpt on the mark's one line", () => {
    expect(quotedReplyLine({ author: "  kim\nlopez ", text: "a  message\nover lines" })).toBe(
      "> Quoted from kim lopez: a message over lines",
    );
    expect(quotedReplyLine({ author: "x".repeat(60), text: "hi" })).toBe(
      `${QUOTE_MARK}${"x".repeat(40)}: hi`,
    );
  });

  it("keeps a quote author valid when its width limit cuts through an emoji", () => {
    const author = "a".repeat(39);
    const line = quotedReplyLine({ author: `${author}🙂name`, text: "Next step." });
    expect(line.isWellFormed()).toBe(true);
    expect(line).toBe(`${QUOTE_MARK}${author}: Next step.`);
  });

  it("reads back what it wrote, and only what it wrote", () => {
    const quote = {
      author: "Agent",
      text: "The export needs about 9 GB, so the job failed with exit code…",
    };
    const written = quotedReply(quote, "I'll add the cleanup step.");
    const [first] = written.split("\n\n");
    expect(parseQuotedReply(first ?? "")).toEqual(quote);
    expect(parseQuotedReply("I'll add the cleanup step.")).toBeUndefined();
    expect(parseQuotedReply("> Not a marked quote")).toBeUndefined();
    expect(parseQuotedReply("> Quoted from Agent")).toBeUndefined();
    expect(parseQuotedReply("> Quoted from Agent: ")).toBeUndefined();
  });

  it("reads a quote only where the person's words start, after the speaker the host wrote in front", () => {
    const written = quotedReply({ author: "lena", text: "After lunch." }, "Thanks.");
    const [first] = written.split("\n\n");
    expect(parseQuotedReply(first ?? "")?.author).toBe("lena");
    expect(parseQuotedReply(`[kim]\n${first ?? ""}`)).toBeUndefined();
  });
});
