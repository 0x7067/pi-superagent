import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { personIdentity, splitAuthor } from "../src/client/people.ts";
import { PersonMark } from "../src/client/Person.tsx";
import { TranscriptList } from "../src/client/Transcript.tsx";
import type { TranscriptEntry } from "../src/client/session-state.ts";

describe("person identity", () => {
  it("is the same for the same name, whatever its case or outer spaces", () => {
    expect(personIdentity("Alice")).toEqual(personIdentity("  alice "));
  });

  it("differs between names", () => {
    const names = ["ana", "kim", "rui", "tomás", "bo", "li", "sam", "dee"];
    const looks = new Set(
      names.map((name) => {
        const { hue, cells } = personIdentity(name);
        return `${Math.round(hue)}:${cells.map(Number).join("")}`;
      }),
    );
    expect(looks.size).toBeGreaterThanOrEqual(7);
  });

  it("never uses the gold hues and always sets at least one tile", () => {
    for (let index = 0; index < 500; index += 1) {
      const { hue, cells } = personIdentity(`person-${index}`);
      expect(hue < 30 || hue >= 125).toBe(true);
      expect(cells).toHaveLength(9);
      expect(cells.some(Boolean)).toBe(true);
      for (let row = 0; row < 3; row += 1) expect(cells[row * 3]).toBe(cells[row * 3 + 2]);
    }
  });

  it("draws one square per set tile", () => {
    const { cells } = personIdentity("ana");
    const markup = renderToStaticMarkup(createElement(PersonMark, { name: "ana" }));
    expect(markup.match(/<rect/g)?.length).toBe(cells.filter(Boolean).length);
    expect(markup).toContain('aria-hidden="true"');
  });
});

describe("splitAuthor", () => {
  it("splits the author from the body", () => {
    expect(splitAuthor("[Alice]\nhi")).toEqual({ author: "Alice", text: "hi" });
  });

  it("leaves text without a prefix alone", () => {
    expect(splitAuthor("hi")).toEqual({ text: "hi" });
  });

  it("needs the newline after the bracket", () => {
    expect(splitAuthor("[a]b")).toEqual({ text: "[a]b" });
  });

  it("keeps an empty body for a prefix alone", () => {
    expect(splitAuthor("[Alice]\n")).toEqual({ author: "Alice", text: "" });
  });

  it("splits only the first line prefix", () => {
    expect(splitAuthor("[Alice]\n[Bob]\nhi")).toEqual({ author: "Alice", text: "[Bob]\nhi" });
  });
});

const userEntry = (id: number, text: string): TranscriptEntry => ({
  id,
  conversationId: 1,
  kind: "user",
  role: "user",
  text,
  canFork: true,
});

describe("authorship in the transcript", () => {
  const render = (viewer: string) =>
    renderToStaticMarkup(
      createElement(TranscriptList, {
        entries: [userEntry(1, "[Alice]\nhello there"), userEntry(2, "plain text")],
        tools: [],
        runActive: false,
        viewer,
      }),
    );

  it("shows the author instead of User and drops the bracket prefix", () => {
    const markup = render("Bob");
    expect(markup).toContain("<strong>Alice</strong>");
    expect(markup).toContain("hello there");
    expect(markup).not.toContain("[Alice]");
    expect(markup).toContain("<strong>User</strong>");
  });

  it("marks the viewer's own messages", () => {
    expect(render("Alice")).toContain("transcript-message--own");
    expect(render("Alice")).toContain("person-you");
    expect(render("Bob")).not.toContain("transcript-message--own");
  });
});
