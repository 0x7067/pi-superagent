import { describe, expect, it } from "vitest";
import type { WorkItemSummary } from "../src/protocol.ts";
import {
  conversationLabel,
  itemsByConversation,
  proposalHeading,
  proposalsOf,
  startPrompt,
  workItemDetail,
} from "../src/client/work-items.ts";

const item = (fields: Partial<WorkItemSummary> & Pick<WorkItemSummary, "id">): WorkItemSummary => ({
  conversationId: 2,
  title: "Fix login",
  repo: "acme/web",
  status: "running",
  ...fields,
});

describe("conversationLabel", () => {
  it("names a work item's conversation by its issue and title, or its title alone for chat work", () => {
    expect(conversationLabel({ id: 2 }, item({ id: "12", issue: 12 }), true)).toBe("#12 Fix login");
    expect(conversationLabel({ id: 2 }, item({ id: "c2" }), true)).toBe("Fix login");
  });

  it("calls the main conversation of a session with work items Chat", () => {
    expect(conversationLabel({ id: 1 }, undefined, true)).toBe("Chat");
    expect(conversationLabel({ id: 1 })).toBe("Main conversation (id: 1)");
  });

  it("describes the other conversations by where they come from", () => {
    expect(conversationLabel({ id: 3, owner: { conversationId: 2 } } as never)).toBe(
      "Subagent (id: 3, owner: 2)",
    );
    expect(conversationLabel({ id: 4, parent: { conversationId: 1, at: 7 } } as never)).toBe(
      "Fork (id: 4, from: 7)",
    );
    expect(conversationLabel({ id: 5 })).toBe("Conversation (id: 5)");
  });
});

describe("proposals", () => {
  const items = [
    item({ id: "12", issue: 12 }),
    item({ id: "17", issue: 17, conversationId: 1, status: "proposed", title: "Rate limit" }),
    item({ id: "s1", conversationId: 1, status: "proposed", title: "Idea" }),
  ];

  it("are the proposed items, which have no conversation of their own", () => {
    expect(proposalsOf(items).map(({ id }) => id)).toEqual(["17", "s1"]);
    expect([...itemsByConversation(items).keys()]).toEqual([2]);
  });

  it("show where they came from and start with the prompt for it", () => {
    expect(proposalHeading(items[1]!)).toBe("#17 Rate limit");
    expect(proposalHeading(items[2]!)).toBe("Slack Idea");
    expect(startPrompt({ id: "17", issue: 17 })).toBe("Start work on issue #17.");
    expect(startPrompt({ id: "s1" })).toBe("Start the work proposed from Slack, reference s1.");
  });
});

describe("workItemDetail", () => {
  it("links the issue and pull request and tells the grant", () => {
    const detail = workItemDetail(
      item({
        id: "12",
        issue: 12,
        prUrl: "https://github.com/acme/web/pull/40",
        grant: { source: "github", by: "kim", strength: "explicit", allowedBy: "writer" },
      }),
    );
    expect(detail).toEqual({
      status: "Running",
      issue: "Issue #12",
      issueUrl: "https://github.com/acme/web/issues/12",
      prUrl: "https://github.com/acme/web/pull/40",
      grant: "Asked by kim on GitHub, allowed by write access",
    });
  });

  it("leaves out what the item lacks", () => {
    expect(workItemDetail(item({ id: "c2", status: "needs-human" }))).toEqual({
      status: "Needs you",
      issue: "",
      issueUrl: "",
      prUrl: "",
      grant: "",
    });
  });
});
