import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PeopleStrip } from "../src/client/PersonMark.tsx";
import {
  PERSON_COLOURS,
  initials,
  personColour,
  sameName,
  splitAuthor,
} from "../src/client/people.ts";
import type { TranscriptEntry } from "../src/client/session-state.ts";
import { TranscriptList } from "../src/client/Transcript.tsx";
import { groupWork } from "../src/client/work-groups.ts";
import type { ConversationSummary, WorkItemSummary, WorkStatus } from "../src/protocol.ts";

describe("person identity", () => {
  it("gives a name the same colour every time, whatever its case", () => {
    expect(personColour("Alice")).toBe(personColour("Alice"));
    expect(personColour("Alice")).toBe(personColour("  alice "));
  });

  it("keeps every colour inside the palette and uses more than one", () => {
    const names = ["ana", "kim", "rui", "tomás", "li", "omar", "zoe", "ines", "bo", "yuki"];
    const colours = names.map(personColour);
    for (const colour of colours) {
      expect(Number.isInteger(colour)).toBe(true);
      expect(colour).toBeGreaterThanOrEqual(0);
      expect(colour).toBeLessThan(PERSON_COLOURS);
    }
    expect(new Set(colours).size).toBeGreaterThan(2);
  });

  it("draws initials from the first two words, or the first two letters", () => {
    expect(initials("Alice")).toBe("AL");
    expect(initials("alice smith")).toBe("AS");
    expect(initials("tomás")).toBe("TO");
    expect(initials("   ")).toBe("?");
    expect(sameName("Kim", " kim ")).toBe(true);
  });
});

describe("splitAuthor", () => {
  it("separates the author from the text", () => {
    expect(splitAuthor("[Alice]\nhi")).toEqual({ author: "Alice", text: "hi" });
  });

  it("leaves unprefixed text alone", () => {
    expect(splitAuthor("hi")).toEqual({ text: "hi" });
  });

  it("needs the line break after the bracket", () => {
    expect(splitAuthor("[a]b")).toEqual({ text: "[a]b" });
  });

  it("accepts a prefix with nothing after it", () => {
    expect(splitAuthor("[Alice]\n")).toEqual({ author: "Alice", text: "" });
  });

  it("takes only the first prefix", () => {
    expect(splitAuthor("[Alice]\n[Bob]\nhi")).toEqual({ author: "Alice", text: "[Bob]\nhi" });
  });
});

const userEntry = (id: number, text: string): TranscriptEntry => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  role: "user",
  text,
  timestamp: 1,
  canFork: true,
});

const renderEntries = (entries: readonly TranscriptEntry[], viewer?: string): string =>
  renderToStaticMarkup(
    createElement(TranscriptList, { entries, tools: [], runActive: false, viewer }),
  );

describe("authorship in the transcript", () => {
  it("shows the author in place of User and leaves the prefix out", () => {
    const markup = renderEntries([userEntry(1, "[Alice]\nship it")]);
    expect(markup).toContain("Alice");
    expect(markup).toContain("ship it");
    expect(markup).not.toContain("[Alice]");
    expect(markup).not.toContain(">User<");
  });

  it("marks the viewer's own messages and nobody else's", () => {
    const own = renderEntries([userEntry(1, "[Alice]\nmine")], "alice");
    const other = renderEntries([userEntry(1, "[Bob]\ntheirs")], "alice");
    expect(own).toContain("transcript-message--own");
    expect(own).toContain(">you<");
    expect(other).not.toContain("transcript-message--own");
    expect(other).not.toContain(">you<");
  });

  it("falls back to User when a message names no author", () => {
    const markup = renderEntries([userEntry(1, "plain")]);
    expect(markup).toContain("User");
    expect(markup).toContain("plain");
  });
});

describe("people strip", () => {
  it("lists the viewer first, marked as you, and each person once", () => {
    const markup = renderToStaticMarkup(
      createElement(PeopleStrip, {
        viewer: "kim",
        people: [
          { username: "ana", conversationId: 1 },
          { username: "kim", conversationId: 2 },
          { username: "ana" },
        ],
      }),
    );
    expect(markup.indexOf("kim")).toBeLessThan(markup.indexOf("ana"));
    expect(markup.match(/>ana</g)).toHaveLength(1);
    expect(markup).toContain(">you<");
  });

  it("shows the viewer alone until the server lists people", () => {
    const markup = renderToStaticMarkup(createElement(PeopleStrip, { viewer: "kim", people: [] }));
    expect(markup).toContain(">kim<");
  });
});

const conversation = (id: number): ConversationSummary => ({ id });
const work = (
  conversationId: number,
  status: WorkStatus,
  id = `w${conversationId}`,
): WorkItemSummary => ({
  id,
  conversationId,
  title: `Item ${id}`,
  repo: "example-org/example-repo",
  status,
});

describe("grouping work by who it waits on", () => {
  const conversations = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(conversation);
  const items = [
    work(2, "running"),
    work(3, "closed"),
    work(4, "done"),
    work(5, "needs-human"),
    work(6, "queued"),
    work(7, "failed"),
    work(1, "proposed", "p1"),
  ];
  const groups = groupWork(conversations, items);

  it("orders the groups: waits for you, in motion, conversations, settled", () => {
    expect(groups.map(({ name }) => name)).toEqual([
      "waiting",
      "moving",
      "conversations",
      "settled",
    ]);
  });

  it("puts a question first, then a failure, a result, and proposals last", () => {
    const waiting = groups[0].entries.map((entry) =>
      entry.kind === "proposal" ? "proposal" : entry.workItem?.status,
    );
    expect(waiting).toEqual(["needs-human", "failed", "done", "proposal"]);
  });

  it("keeps running work ahead of queued work", () => {
    const moving = groups[1].entries.map((entry) =>
      entry.kind === "conversation" ? entry.workItem?.status : undefined,
    );
    expect(moving).toEqual(["running", "queued"]);
  });

  it("leaves the main chat first among plain conversations and keeps settled work last", () => {
    const plain = groups[2].entries.map((entry) =>
      entry.kind === "conversation" ? entry.conversation.id : undefined,
    );
    expect(plain).toEqual([1, 8, 9]);
    expect(groups[3].entries).toHaveLength(1);
  });

  it("omits empty groups", () => {
    expect(groupWork([conversation(1)], []).map(({ name }) => name)).toEqual(["conversations"]);
    expect(groupWork([], [])).toEqual([]);
  });
});

describe("settled rows on the board", () => {
  it("keep who has a closed conversation open, and drop only its status", async () => {
    const { WorkBoard } = await import("../src/client/WorkBoard.tsx");
    const markup = renderToStaticMarkup(
      createElement(WorkBoard, {
        id: "work-board",
        conversations: [conversation(7)],
        workItems: [work(7, "closed")],
        people: [{ username: "rui", conversationId: 7 }],
        viewer: "kim",
        activeConversationId: 1,
        connected: true,
        onFollow: () => undefined,
        onCreate: () => undefined,
        onStartProposal: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(markup).toContain("board-row--settled");
    expect(markup).toContain("Open by rui");
  });
});
