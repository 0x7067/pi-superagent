import { findItemReference } from "../work-item-reference.ts";
import { grantSentence } from "../grant.ts";
import {
  ROOT_CONVERSATION_ID,
  type ConversationSummary,
  type ProposalSummary,
  type WorkItemSummary,
} from "../protocol.ts";

/**
 * The name a person says an item by, and the one the app shows where it names the item: its handle when it has one,
 * else the title it was opened with. An item opened for an issue is named by the issue's line instead.
 */
export const itemHeading = (item: WorkItemSummary): string => item.handle ?? item.title;

/**
 * The item a reference names, by its key or by its handle — the main agent's own tools accept both, and a relay line in
 * the transcript says which item a message went to.
 */
export const itemByReference = (
  items: readonly WorkItemSummary[],
  ref: string,
): WorkItemSummary | undefined => {
  const found = findItemReference(items, ref, (item) => item.id);
  return found.kind === "item" ? found.item : undefined;
};

/**
 * A conversation's label: its work item's issue number and title; the name its first request gave a conversation a
 * person forked; "Chat" for the main conversation of a session that has work items (`inRepository`), where a person
 * talks to the agent about the work; else its place in the session.
 */
export const conversationLabel = (
  { id, owner, title }: ConversationSummary,
  workItem?: WorkItemSummary,
  inRepository = false,
): string => {
  if (workItem !== undefined) {
    return workItem.issue === undefined
      ? itemHeading(workItem)
      : `#${workItem.issue} ${workItem.title}`;
  }
  if (id === ROOT_CONVERSATION_ID && inRepository) return "Chat";
  if (id === ROOT_CONVERSATION_ID) return `Main conversation (id: ${id})`;
  // A chat a person started is named after its first message; one the agent has not named yet reads "New chat".
  if (title !== undefined && title !== "") return title;
  if (owner === undefined) return inRepository ? "New chat" : `Conversation (id: ${id})`;
  return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
};

/** The work items that have a conversation, by that conversation. */
export const itemsByConversation = (
  items: readonly WorkItemSummary[],
): Map<number, WorkItemSummary> => new Map(items.map((item) => [item.conversationId, item]));

/** Where a proposal came from, as a noun: "issue #17", or "Slack". */
export const proposalOrigin = ({ source }: ProposalSummary): string =>
  source.kind === "issue" ? `issue #${source.issue}` : "Slack";

/** What a proposal shows as its title: where it came from, then what it is. */
export const proposalHeading = (proposal: ProposalSummary): string =>
  `${proposal.source.kind === "issue" ? `#${proposal.source.issue}` : "Slack"} ${proposal.title}`;

/** The prompt that starts a proposal, sent to the main conversation. */
export const startPrompt = ({ id, source }: ProposalSummary): string =>
  source.kind === "issue"
    ? `Start work on issue #${source.issue}.`
    : `Start the work proposed from Slack, reference ${id}.`;

/** What the active work item's detail line shows; a link or the grant is "" when the item has none. */
export interface WorkItemDetail {
  /** What the item is called in the address a person shares: the issue number, or `c2` for work asked for in the chat. */
  readonly key: string;
  /** The item's own address in the app, the one its Copy link offers; a work item's key is what it names. */
  readonly href: string;
  readonly issue: string;
  /** "" unless the repository is an `owner/name` GitHub allows: the text shows, with no link. */
  readonly issueUrl: string;
  /** Whether the item has a pull request, linked or not. */
  readonly hasPr: boolean;
  /** "" unless the pull request is an `https://github.com/` address. */
  readonly prUrl: string;
  readonly grant: string;
  /** Who asked to wait and what lifts it, one sentence per hold; "" when nobody did. */
  readonly hold: string;
  /** The item this one was forked from, when it was: its name and the conversation to open. */
  readonly fork?: { readonly label: string; readonly conversationId: number };
}

/**
 * A work item's own address in the app: its key, which is the issue number or `c2` for work asked for in the chat. It is
 * what a person shares, so it names the item rather than the conversation the session happens to keep it in.
 */
export const workItemHref = (key: string): string => `/w/${encodeURIComponent(key)}`;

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
  key: item.id,
  href: workItemHref(item.id),
  issue: item.issue === undefined ? "" : `Issue #${item.issue}`,
  issueUrl:
    item.issue === undefined || !GITHUB_REPOSITORY.test(item.repo)
      ? ""
      : `https://github.com/${item.repo}/issues/${item.issue}`,
  hasPr: item.prUrl !== undefined,
  prUrl: item.prUrl === undefined ? "" : githubPullRequest(item.prUrl),
  grant: item.grant === undefined ? "" : grantSentence(item.grant),
  hold: holdSentence(item),
  ...(item.grant?.fork === undefined
    ? {}
    : {
        fork: {
          label: `From ${item.grant.fork.item}`,
          conversationId: item.grant.fork.conversationId,
        },
      }),
});

/** Who asked to wait and what lifts it: "On hold for ada until the product design is settled". */
export const holdSentence = (item: WorkItemSummary): string =>
  (item.holds ?? []).map(({ by, until }) => `On hold for ${by} until ${until}`).join(". ");

/** Who asked to wait, for a row's phrase: "On hold for ada"; "" when nobody did. */
export const holdersOf = (item: WorkItemSummary): string =>
  (item.holds ?? []).length === 0
    ? ""
    : `On hold for ${[...new Set(item.holds!.map(({ by }) => by))].join(" and ")}`;
