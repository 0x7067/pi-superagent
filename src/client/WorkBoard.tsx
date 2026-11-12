import type { MouseEvent, Ref } from "react";
import {
  ROOT_CONVERSATION_ID,
  type ConversationSummary,
  type Participant,
  type WorkItemSummary,
  type WorkStatus,
} from "../protocol.ts";
import { waitsForPerson } from "./bottom-line.ts";
import { PersonMarks } from "./PersonMark.tsx";
import { sameName } from "./people.ts";
import { groupTitle, groupWork, type BoardEntry } from "./work-groups.ts";

export const workStatusLabel: Record<WorkStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  "needs-human": "Needs you",
  failed: "Failed",
  closed: "Closed",
  proposed: "Proposed",
};

export const conversationLabel = (
  { id, parent, owner }: ConversationSummary,
  workItem?: WorkItemSummary,
  inRepository = false,
): string => {
  if (workItem !== undefined) {
    return workItem.issue === undefined ? workItem.title : `#${workItem.issue} ${workItem.title}`;
  }
  // In the repository's session the main conversation is where a person talks to the agent about the work.
  if (id === ROOT_CONVERSATION_ID && inRepository) return "Chat";
  if (id === ROOT_CONVERSATION_ID) return `Main conversation (id: ${id})`;
  if (owner !== undefined) return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
  if (parent !== undefined) return `Fork (id: ${id}, from: ${parent.at})`;
  return `Conversation (id: ${id})`;
};

/** A status in words, with a shape that carries the same meaning without colour. */
export function WorkItemStatus({ workItem }: { readonly workItem: WorkItemSummary | undefined }) {
  if (workItem === undefined) return null;
  return (
    <span
      className={`work-status work-status--${workItem.status}`}
      data-waits={waitsForPerson(workItem.status) ? "yes" : "no"}
    >
      {workStatusLabel[workItem.status]}
    </span>
  );
}

interface WorkBoardProps {
  readonly id: string;
  readonly conversations: readonly ConversationSummary[];
  readonly workItems: readonly WorkItemSummary[];
  readonly people: readonly Participant[];
  readonly viewer: string;
  readonly activeConversationId: number | undefined;
  readonly connected: boolean;
  readonly onFollow: (event: MouseEvent<HTMLAnchorElement>, conversationId: number) => void;
  readonly onCreate: () => void;
  readonly onStartProposal: (issue: number) => void;
  /** On a narrow screen the board is a sheet with its own close control. */
  readonly onClose: () => void;
  readonly closeRef?: Ref<HTMLButtonElement>;
}

export function WorkBoard({
  id,
  conversations,
  workItems,
  people,
  viewer,
  activeConversationId,
  connected,
  onFollow,
  onCreate,
  onStartProposal,
  onClose,
  closeRef,
}: WorkBoardProps) {
  const groups = groupWork(conversations, workItems);
  const inRepository = workItems.some(({ status }) => status !== "proposed");
  const hereIn = (conversationId: number): string[] =>
    people
      .filter((person) => person.conversationId === conversationId)
      .map(({ username }) => username)
      .sort((a, b) => Number(sameName(b, viewer)) - Number(sameName(a, viewer)));

  const row = (entry: BoardEntry, settled: boolean) => {
    if (entry.kind === "proposal") {
      const { proposal } = entry;
      return (
        <li key={`proposal-${proposal.id}`} className="board-row board-row--proposal">
          <p className="board-title">
            {proposal.issue === undefined ? proposal.title : `#${proposal.issue} ${proposal.title}`}
          </p>
          <p className="board-plan">{proposal.plan}</p>
          <div className="board-meta">
            <span className="work-status work-status--proposed" data-waits="yes">
              {workStatusLabel.proposed}
            </span>
            <button
              type="button"
              className="button button--primary button--small"
              disabled={!connected || proposal.issue === undefined}
              onClick={() =>
                proposal.issue === undefined ? undefined : onStartProposal(proposal.issue)
              }
            >
              Start
            </button>
          </div>
        </li>
      );
    }
    const { conversation, workItem } = entry;
    const current = conversation.id === activeConversationId;
    const here = hereIn(conversation.id);
    return (
      <li key={conversation.id} className={`board-row${settled ? " board-row--settled" : ""}`}>
        <a
          href={`?conversation=${conversation.id}`}
          aria-current={current ? "page" : undefined}
          onClick={(event) => onFollow(event, conversation.id)}
        >
          <span className="board-title">
            {conversationLabel(conversation, workItem, inRepository)}
          </span>
          {workItem === undefined && here.length === 0 ? null : (
            <span className="board-meta">
              <WorkItemStatus workItem={workItem} />
              <PersonMarks names={here} viewer={viewer} />
            </span>
          )}
        </a>
      </li>
    );
  };

  return (
    <nav className="work-board" id={id} aria-label="Conversations">
      <div className="work-board-head">
        <span>Work</span>
        <button ref={closeRef} type="button" className="button button--quiet" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="work-board-scroll" tabIndex={0}>
        {conversations.length === 0 ? (
          <p className="board-empty">No conversations yet.</p>
        ) : (
          groups.map((group) => (
            <section
              key={group.name}
              className={`board-group board-group--${group.name}`}
              aria-labelledby={`group-${group.name}`}
            >
              <h2 id={`group-${group.name}`} className="board-group-title">
                <span>{groupTitle[group.name]}</span>
                <span className="num board-group-count">{group.entries.length}</span>
              </h2>
              <ul>{group.entries.map((entry) => row(entry, group.name === "settled"))}</ul>
            </section>
          ))
        )}
      </div>
      <div className="work-board-foot">
        <button
          type="button"
          className="button button--block"
          onClick={onCreate}
          disabled={!connected}
        >
          New conversation
        </button>
      </div>
    </nav>
  );
}
