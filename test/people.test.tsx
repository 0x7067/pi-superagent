import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PersonMark, tinctureFor } from "../src/client/PersonMark.tsx";
import { splitAuthor, TranscriptMessage } from "../src/client/Transcript.tsx";
import type { TranscriptEntry } from "../src/client/session-state.ts";

describe("tinctureFor", () => {
  it("is stable and stays within the six tinctures", () => {
    for (const name of ["ana", "rui", "Kim", "", "名前", "a".repeat(500)]) {
      const tincture = tinctureFor(name);
      expect(tincture).toBe(tinctureFor(name));
      expect(Number.isInteger(tincture)).toBe(true);
      expect(tincture).toBeGreaterThanOrEqual(0);
      expect(tincture).toBeLessThanOrEqual(5);
    }
  });

  it("gives different people different tinctures often enough to tell them apart", () => {
    const used = new Set(["ana", "rui", "kim", "lee", "sam", "ola", "eve", "tom"].map(tinctureFor));
    expect(used.size).toBeGreaterThan(2);
  });
});

describe("PersonMark", () => {
  it("shows the first letter and names the person for assistive technology", () => {
    const markup = renderToStaticMarkup(createElement(PersonMark, { username: "ana" }));
    expect(markup).toContain('aria-label="ana"');
    expect(markup).toContain('title="ana"');
    expect(markup).toContain(">A<");
    expect(markup).not.toContain("person-mark--self");
  });

  it("marks the viewer", () => {
    expect(
      renderToStaticMarkup(createElement(PersonMark, { username: "kim", self: true })),
    ).toContain("person-mark--self");
  });
});

describe("splitAuthor", () => {
  it("takes the author out of a prefixed message", () => {
    expect(splitAuthor("[Alice]\nhi")).toEqual({ author: "Alice", text: "hi" });
  });

  it("leaves text without a prefix alone", () => {
    expect(splitAuthor("hi")).toEqual({ text: "hi" });
  });

  it("needs a newline after the bracket", () => {
    expect(splitAuthor("[a]b")).toEqual({ text: "[a]b" });
  });

  it("returns an empty body for a prefix alone", () => {
    expect(splitAuthor("[Alice]\n")).toEqual({ author: "Alice", text: "" });
  });
});

const entry = (text: string): TranscriptEntry => ({
  id: 1,
  conversationId: 1,
  kind: "message",
  role: "user",
  text,
  canFork: false,
});

describe("user transcript messages", () => {
  it("show the author in place of User and omit the bracket prefix", () => {
    const markup = renderToStaticMarkup(
      createElement(TranscriptMessage, { entry: entry("[Alice]\nship it"), viewer: "kim" }),
    );
    expect(markup).toContain("Alice");
    expect(markup).toContain("ship it");
    expect(markup).not.toContain("[Alice]");
    expect(markup).not.toContain("User");
    expect(markup).not.toContain("transcript-message--own");
  });

  it("mark the viewer's own messages", () => {
    const markup = renderToStaticMarkup(
      createElement(TranscriptMessage, { entry: entry("[kim]\nhello"), viewer: "kim" }),
    );
    expect(markup).toContain("transcript-message--own");
  });

  it("keep User when no one is named", () => {
    const markup = renderToStaticMarkup(
      createElement(TranscriptMessage, { entry: entry("hello") }),
    );
    expect(markup).toContain("User");
  });
});
