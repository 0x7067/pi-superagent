import { type ConversationId, defineExtension, section, type Tx } from "@earendil-works/pi-durable";
import { SandboxAssignment } from "./subagents.ts";

/**
 * The workspace's computer (ADR 0001): one Nimbus sandbox that belongs to the session, not to a task, so it outlives
 * every turn and every subagent. The main conversation and every chat a person starts run their tools
 * there, and share its files, as Grok Bot's Bots share "a persistent cloud computer with a browser, filesystem, and
 * terminal" (https://docs.x.ai/grok-bot/computer-and-apps#one-computer-shared-by-all-your-bots). Subagents keep
 * sandboxes of their own, made for one job and released with it.
 */
export const computerId = (sessionKey: string): string => `${sessionKey}-computer`;

/**
 * Points a conversation's tools at the workspace's computer. A conversation that already has a sandbox keeps it: an
 * assignment is the conversation's own record, and replacing it would move its files out from under it.
 */
export async function assignComputer(
  tx: Tx,
  conversationId: ConversationId,
  sessionKey: string,
): Promise<void> {
  const assignment = await tx.doc(SandboxAssignment, conversationId);
  if (assignment.id !== undefined) return;
  assignment.id = computerId(sessionKey);
  assignment.kind = "nimbus";
  assignment.shared = true;
}

/** A fork runs where its parent runs when that is the workspace's computer; a task's own sandbox stays the task's. */
export async function inheritComputer(
  tx: Tx,
  parent: ConversationId,
  fork: ConversationId,
): Promise<void> {
  const from = await tx.doc(SandboxAssignment, parent);
  if (from.shared !== true || from.id === undefined) return;
  const to = await tx.doc(SandboxAssignment, fork);
  if (to.id !== undefined) return;
  to.id = from.id;
  if (from.kind !== undefined) to.kind = from.kind;
  to.shared = true;
}

export const COMPUTER_GUIDE =
  "You have a computer of your own: a persistent Nimbus machine shared by every conversation of this workspace, " +
  "which keeps its files between conversations, restarts and days. Your home directory is /home/user, and relative " +
  "paths resolve against it. It has a shell with the usual Unix commands, node, bun, npm, git, python, ruby and " +
  "clang; it has no Docker, no apt and no browser of its own: the browser_ tools reach the workspace's browser. " +
  "Use it for quick work with files, commands and code. Put work " +
  "that is long or can run in parallel in a subagent instead, which gets a sandbox of its own. Never store a " +
  "password, token or key on it: anything on it is readable by every conversation of the workspace. It needs none: " +
  "what it sends to a connected app's host is signed on the way out, and git reaches GitHub over https " +
  "(https://github.com/<owner>/<repo>.git) with the GitHub connector's token when GitHub is connected.";

/** The computer's prompt section, selected by every conversation that runs on it. */
export const computerExtension = defineExtension({
  name: "computer",
  sections: [section("computer", () => COMPUTER_GUIDE, { tag: false })],
});
