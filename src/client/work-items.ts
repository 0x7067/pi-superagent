import { grantSentence } from "../grant.ts";
import {
  ROOT_CONVERSATION_ID,
  type ConversationSummary,
  type WorkItemSummary,
  type WorkStatus,
} from "../protocol.ts";

export const WORK_STATUS_LABEL: Readonly<Record<WorkStatus, string>> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  "needs-human": "Needs you",
  failed: "Failed",
  closed: "Closed",
  proposed: "Proposed",
};

/**
 * A conversation's label: its work item's issue number and title; "Chat" for the main conversation of a session that
 * has work items (`inRepository`), where a person talks to the agent about the work; else its place in the session.
 */
export const conversationLabel = (
  { id, parent, owner }: ConversationSummary,
  workItem?: WorkItemSummary,
  inRepository = false,
): string => {
  if (workItem !== undefined) {
    return workItem.issue === undefined ? workItem.title : `#${workItem.issue} ${workItem.title}`;
  }
  if (id === ROOT_CONVERSATION_ID && inRepository) return "Chat";
  if (id === ROOT_CONVERSATION_ID) return `Main conversation (id: ${id})`;
  if (owner !== undefined) return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
  if (parent !== undefined) return `Fork (id: ${id}, from: ${parent.at})`;
  return `Conversation (id: ${id})`;
};

/** A proposal is an issue the agent could take; it has no conversation of its own. */
export const proposalsOf = (items: readonly WorkItemSummary[]): WorkItemSummary[] =>
  items.filter((item) => item.status === "proposed");

/** The work items that have a conversation, by that conversation. */
export const itemsByConversation = (
  items: readonly WorkItemSummary[],
): Map<number, WorkItemSummary> =>
  new Map(
    items.filter((item) => item.status !== "proposed").map((item) => [item.conversationId, item]),
  );

/** What a proposal shows as its title: where it came from, then what it is. */
export const proposalHeading = (proposal: WorkItemSummary): string =>
  `${proposal.issue === undefined ? "Slack" : `#${proposal.issue}`} ${proposal.title}`;

/** The prompt that starts a proposal, sent to the main conversation. */
export const startPrompt = (proposal: { id: string; issue?: number }): string =>
  proposal.issue === undefined
    ? `Start the work proposed from Slack, reference ${proposal.id}.`
    : `Start work on issue #${proposal.issue}.`;

/** What the active work item's detail line shows; a link or the grant is "" when the item has none. */
export interface WorkItemDetail {
  readonly status: string;
  readonly issue: string;
  /** "" unless the repository is an `owner/name` GitHub allows: the text shows, with no link. */
  readonly issueUrl: string;
  /** Whether the item has a pull request, linked or not. */
  readonly hasPr: boolean;
  /** "" unless the pull request is an `https://github.com/` address. */
  readonly prUrl: string;
  readonly grant: string;
}

// GitHub's owner (letters, digits and hyphens) and repository name (letters, digits, hyphens, underscores and dots).
const GITHUB_REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.+$)[A-Za-z0-9._-]+$/;

const githubPullRequest = (value: string): string => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      url.username === "" &&
      url.password === "" &&
      url.port === ""
      ? value
      : "";
  } catch {
    return "";
  }
};

export const workItemDetail = (item: WorkItemSummary): WorkItemDetail => ({
  status: WORK_STATUS_LABEL[item.status],
  issue: item.issue === undefined ? "" : `Issue #${item.issue}`,
  issueUrl:
    item.issue === undefined || !GITHUB_REPOSITORY.test(item.repo)
      ? ""
      : `https://github.com/${item.repo}/issues/${item.issue}`,
  hasPr: item.prUrl !== undefined,
  prUrl: item.prUrl === undefined ? "" : githubPullRequest(item.prUrl),
  grant: item.grant === undefined ? "" : grantSentence(item.grant),
});
