import { describe, expect, it } from "vitest";
import type { ConversationSummary, WorkItemSummary, WorkStatus } from "../src/protocol.ts";
import { groupWork } from "../src/client/work-groups.ts";

const item = (conversationId: number, status: WorkStatus, id = String(conversationId)) =>
  ({
    id,
    conversationId,
    issue: conversationId,
    title: `Item ${id}`,
    repo: "example-org/example-repo",
    status,
  }) satisfies WorkItemSummary;

describe("work grouping", () => {
  const conversations: ConversationSummary[] = [
    { id: 1 },
    { id: 2 },
    { id: 3 },
    { id: 4 },
    { id: 5 },
    { id: 6 },
    { id: 7 },
    { id: 8, owner: { conversationId: 1 } },
    { id: 9, parent: { conversationId: 1, at: 2 } },
  ];
  const workItems: WorkItemSummary[] = [
    item(2, "closed"),
    item(3, "queued"),
    item(4, "done"),
    item(5, "running"),
    item(6, "failed"),
    item(7, "needs-human"),
    { ...item(1, "proposed", "p1"), plan: "Fix it." },
  ];

  it("orders groups by who the work waits on, and what waits by urgency", () => {
    const groups = groupWork(conversations, workItems);
    expect(groups.map(({ key }) => key)).toEqual(["waits", "motion", "chat", "settled"]);
    const [waits, motion, chat, settled] = groups;
    expect(
      waits.rows.map((row) => (row.kind === "proposal" ? "proposal" : row.conversation.id)),
    ).toEqual([7, 6, 4, "proposal"]);
    expect(
      motion.rows.flatMap((row) => (row.kind === "conversation" ? [row.conversation.id] : [])),
    ).toEqual([5, 3]);
    expect(
      chat.rows.flatMap((row) => (row.kind === "conversation" ? [row.conversation.id] : [])),
    ).toEqual([1, 8, 9]);
    expect(
      settled.rows.flatMap((row) => (row.kind === "conversation" ? [row.conversation.id] : [])),
    ).toEqual([2]);
  });

  it("omits empty groups", () => {
    const groups = groupWork([{ id: 1 }, { id: 2 }], [item(2, "running")]);
    expect(groups.map(({ key }) => key)).toEqual(["motion", "chat"]);
    expect(groupWork([], [])).toEqual([]);
  });

  it("keeps settled work last even when it is the only work", () => {
    const groups = groupWork([{ id: 1 }, { id: 2 }], [item(2, "closed")]);
    expect(groups.map(({ key }) => key)).toEqual(["chat", "settled"]);
  });
});
