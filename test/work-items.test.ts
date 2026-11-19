import { handleFrom, handleWords } from "../src/work-item-reference.ts";
import { describe, expect, it } from "vitest";
import {
  waitsForPerson,
  workStage,
  type ProposalSummary,
  type WorkItemSummary,
} from "../src/protocol.ts";
import {
  conversationLabel,
  itemByReference,
  itemHeading,
  proposalHeading,
  proposalOrigin,
  startPrompt,
  workItemDetail,
  workItemHref,
} from "../src/client/work-items.ts";
import { itemKey, lookupItem, type WorkItem, type WorkItemsState } from "../src/workitems.ts";

const item = (fields: Partial<WorkItemSummary> & Pick<WorkItemSummary, "id">): WorkItemSummary => ({
  conversationId: 2,
  title: "Fix login",
  repo: "acme/web",
  status: "running",
  ...fields,
});

describe("a handle taken from a title", () => {
  it("is two to four lower-case words joined by hyphens, the words a person would say", () => {
    expect(handleFrom("Fix the deploy rollback", new Set())).toBe("fix-deploy-rollback");
    expect(handleFrom("New chat button", new Set())).toBe("new-chat-button");
    expect(handleFrom("Add a New Chat button", new Set())).toBe("add-new-chat-button");
    // A title in another script or with accents still gives ASCII words, and a hyphen joins two of them.
    expect(handleFrom("café au lait fails to build", new Set())).toBe("cafe-au-lait-fails");
    expect(handleFrom("Fix the read-only deploy", new Set())).toBe("fix-read-only-deploy");
  });

  it("holds the title's own words, and leaves out the little ones nobody says an item by", () => {
    expect(handleWords("Make the chat button bigger")).toEqual([
      "make",
      "chat",
      "button",
      "bigger",
    ]);
    expect(handleWords("and can we get easier names than c48")).toEqual([
      "get",
      "easier",
      "names",
      "c48",
    ]);
    // A title of little words alone keeps them, rather than giving no handle.
    expect(handleWords("the one")).toEqual(["the", "one"]);
    // A title with no ASCII word at all gives none: the item keeps its key, which is what a person says anyway.
    expect(handleFrom("重建 部署", new Set())).toBeUndefined();
    expect(handleFrom("", new Set())).toBeUndefined();
  });

  it("takes a short numeric suffix when its words are already an item's own, never another word", () => {
    expect(handleFrom("Fix the deploy rollback", new Set(["fix-deploy-rollback"]))).toBe(
      "fix-deploy-rollback-2",
    );
    expect(
      handleFrom(
        "Fix the deploy rollback",
        new Set(["fix-deploy-rollback", "fix-deploy-rollback-2"]),
      ),
    ).toBe("fix-deploy-rollback-3");
  });
});

describe("the item a reference names", () => {
  const workItem = (fields: Partial<WorkItem> & Pick<WorkItem, "title">): WorkItem =>
    ({
      repo: "acme/web",
      baseBranch: "main",
      branch: "superagent/chat-1",
      conversationId: 2,
      sandboxId: "session-2",
      status: "running",
      prepared: true,
      briefed: true,
      handled: [],
      pending: [],
      ...fields,
    }) as WorkItem;
  const state = (items: readonly WorkItem[]): Pick<WorkItemsState, "items"> => ({
    items: Object.fromEntries(items.map((item) => [item.id ?? String(item.issue), item])),
  });
  const itemState = state([
    workItem({ id: "c1", handle: "new-chat-button", title: "Add the new chat button" }),
    workItem({ id: "c2", handle: "tidy-chat", title: "Tidy the chat" }),
    workItem({ issue: 12, title: "Fix login" }),
  ]);

  it("finds an item by its key, as an issue's number or as a chat key", () => {
    expect(lookupItem(itemState, "c2")).toMatchObject({ kind: "item", item: { id: "c2" } });
    expect(lookupItem(itemState, "12")).toMatchObject({ kind: "item", item: { issue: 12 } });
    expect(lookupItem(itemState, "#12")).toMatchObject({ kind: "item", item: { issue: 12 } });
  });

  it("finds an item by its handle, whatever case a person wrote it in", () => {
    expect(lookupItem(itemState, "new-chat-button")).toMatchObject({
      kind: "item",
      item: { id: "c1" },
    });
    expect(lookupItem(itemState, " New-Chat-Button ")).toMatchObject({
      kind: "item",
      item: { id: "c1" },
    });
  });

  it("finds an item by the words of its title, as a person says them", () => {
    // "the new chat button one" reaches the item whose title, or whose handle, carries those words.
    expect(lookupItem(itemState, "the new chat button one")).toMatchObject({
      kind: "item",
      item: { id: "c1" },
    });
    expect(lookupItem(itemState, "tidy")).toMatchObject({ kind: "item", item: { id: "c2" } });
    expect(lookupItem(itemState, "login")).toMatchObject({ kind: "item", item: { issue: 12 } });
  });

  it("names nothing it does not hold, and refuses to guess between two items", () => {
    expect(lookupItem(itemState, "the dark mode one")).toEqual({ kind: "none" });
    expect(lookupItem(itemState, "")).toEqual({ kind: "none" });
    expect(lookupItem(state([workItem({ id: "c1", title: "Upgrade Node 24" })]), "#24")).toEqual({
      kind: "none",
    });
    expect(handleFrom("C2", new Set())).toBe("c2-2");
    expect(handleFrom("24", new Set())).toBe("24-2");
    // Two items carry the words a person said: the caller is told which they are, and says which one they mean.
    const found = lookupItem(itemState, "chat");
    expect(found.kind).toBe("many");
    expect(found.kind === "many" ? found.items.map((item) => itemKey(item)) : []).toEqual([
      "c1",
      "c2",
    ]);
  });
});

describe("the name of an item", () => {
  it("is the handle where the item has one, and the title where it has none", () => {
    expect(itemHeading(item({ id: "c2", handle: "new-chat-button" }))).toBe("new-chat-button");
    expect(itemHeading(item({ id: "c2" }))).toBe("Fix login");
  });

  it("is found by the key an item is addressed by, or by the handle it answers to", () => {
    const items = [item({ id: "12", issue: 12 }), item({ id: "c2", handle: "new-chat-button" })];
    expect(itemByReference(items, "c2")?.id).toBe("c2");
    expect(itemByReference(items, " new-chat-button ")?.id).toBe("c2");
    expect(itemByReference(items, "12")?.id).toBe("12");
    expect(itemByReference(items, "#12")?.id).toBe("12");
    expect(
      itemByReference([item({ id: "c2", title: "Tidy the chat" })], "the tidy chat one")?.id,
    ).toBe("c2");
    expect(itemByReference(items, "no-such-item")).toBeUndefined();
  });
});

describe("conversationLabel", () => {
  it("names a work item's conversation by its issue and title, or its title alone for chat work", () => {
    expect(conversationLabel({ id: 2 }, item({ id: "12", issue: 12 }), true)).toBe("#12 Fix login");
    expect(conversationLabel({ id: 2 }, item({ id: "c2" }), true)).toBe("Fix login");
    expect(conversationLabel({ id: 2 }, item({ id: "c2", handle: "new-chat-button" }), true)).toBe(
      "new-chat-button",
    );
  });

  it("calls the main conversation of a session with work items Chat", () => {
    expect(conversationLabel({ id: 1 }, undefined, true)).toBe("Chat");
    expect(conversationLabel({ id: 1 })).toBe("Main conversation (id: 1)");
  });

  it("describes the other conversations by where they come from", () => {
    expect(conversationLabel({ id: 3, owner: { conversationId: 2 } } as never)).toBe(
      "Subagent (id: 3, owner: 2)",
    );
    expect(conversationLabel({ id: 5 })).toBe("Conversation (id: 5)");
  });
});

describe("proposals", () => {
  const issue: ProposalSummary = {
    id: "17",
    title: "Rate limit",
    plan: "Add a limiter.",
    source: { kind: "issue", issue: 17 },
  };
  const slack: ProposalSummary = {
    id: "slack:C1:1.1",
    title: "Idea",
    plan: "Look into it.",
    source: { kind: "slack" },
  };

  it("show where they came from and start with the prompt for it", () => {
    expect(proposalHeading(issue)).toBe("#17 Rate limit");
    expect(proposalHeading(slack)).toBe("Slack Idea");
    expect(proposalOrigin(issue)).toBe("issue #17");
    expect(proposalOrigin(slack)).toBe("Slack");
    expect(startPrompt(issue)).toBe("Start work on issue #17.");
    expect(startPrompt(slack)).toBe("Start the work proposed from Slack, reference slack:C1:1.1.");
  });
});

describe("workStage", () => {
  it.each([
    [{ status: "queued", held: true }, "queued", false],
    [{ status: "running", held: true }, "running", false],
    [{ status: "needs-human", held: true }, "answer", true],
    [{ status: "done", prReady: true }, "review", true],
    [{ status: "done" }, "finished", false],
    [{ status: "failed", held: true }, "failed", false],
    [{ status: "closed", held: true }, "closed", false],
  ] as const)("reads %o as %s", (fields, stage, waits) => {
    expect(workStage(item({ id: "7", ...fields }))).toBe(stage);
    expect(waitsForPerson(workStage(item({ id: "7", ...fields })))).toBe(waits);
  });
});

describe("workItemHref", () => {
  it("names the item, not the conversation the session keeps it in", () => {
    expect(workItemHref("42")).toBe("/w/42");
    expect(workItemHref("c2")).toBe("/w/c2");
    // A key that is not a plain word still makes one address, never two.
    expect(workItemHref("a b/c")).toBe("/w/a%20b%2Fc");
  });

  it("is the address a work item's detail offers", () => {
    expect(workItemDetail(item({ id: "42", issue: 42 })).href).toBe(workItemHref("42"));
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
      key: "12",
      href: "/w/12",
      issue: "Issue #12",
      issueUrl: "https://github.com/acme/web/issues/12",
      hasPr: true,
      prUrl: "https://github.com/acme/web/pull/40",
      grant: "Asked by kim on GitHub, allowed by write access",
      hold: "",
    });
  });

  it("says which item a fork came from, and nothing about a correction", () => {
    const forked = workItemDetail(
      item({
        id: "c1",
        grant: {
          source: "chat",
          by: "kim",
          strength: "explicit",
          allowedBy: "access",
          fork: { item: "#7", conversationId: 2, entry: 12 },
        },
      }),
    );
    expect(forked.fork).toEqual({ label: "From #7", conversationId: 2 });
    expect(forked.hold).toBe("");
    expect(Object.keys(forked)).not.toContain("corrected");
  });

  it("says who asked to wait and what lifts it, for each person's hold", () => {
    const held = item({
      id: "12",
      holds: [
        { by: "ada", until: "the product design is settled" },
        { by: "kim", until: "legal approves the copy" },
      ],
    });
    expect(workItemDetail(held).hold).toBe(
      "On hold for ada until the product design is settled. On hold for kim until legal approves the copy",
    );
  });

  it("leaves out what the item lacks", () => {
    expect(workItemDetail(item({ id: "c2", status: "needs-human" }))).toEqual({
      key: "c2",
      href: "/w/c2",
      issue: "",
      issueUrl: "",
      hasPr: false,
      prUrl: "",
      grant: "",
      hold: "",
    });
  });

  it.each([
    "../../x/y",
    "x",
    "acme/web/extra",
    "acme/..",
    "acme/we b",
    "acme/web?x=1",
    "/sessions/x",
    "",
    "acme/",
  ])("links no issue for the repository %j", (repo) => {
    const detail = workItemDetail(item({ id: "12", issue: 12, repo }));
    expect(detail.issue).toBe("Issue #12");
    expect(detail.issueUrl).toBe("");
  });

  it("links the repositories GitHub allows", () => {
    for (const repo of ["a/b", "Acme-Co/web.app_2", "a-b/.github"]) {
      expect(workItemDetail(item({ id: "1", issue: 1, repo })).issueUrl).toBe(
        `https://github.com/${repo}/issues/1`,
      );
    }
  });

  it.each([
    "http://github.com/acme/web/pull/40",
    "mailto:kim@example.com",
    "/sessions/x",
    "javascript:alert(1)",
    "https://evil.example/acme/web/pull/40",
    "https://github.com.evil.example/pull/40",
    "https://user@github.com/acme/web/pull/40",
    "not a url",
  ])("links no pull request for %j", (prUrl) => {
    const detail = workItemDetail(item({ id: "12", issue: 12, prUrl }));
    expect(detail.prUrl).toBe("");
    expect(detail.hasPr).toBe(true);
  });
});
