import {
  type KeyboardEvent,
  type MouseEvent,
  type SubmitEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  MAX_PROMPT_CHARACTERS,
  type ConversationSummary,
  type Participant,
  ROOT_CONVERSATION_ID,
  type WorkItemSummary,
} from "../protocol.ts";
import type { ConversationSnapshot } from "./session-state.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { bottomLine, bottomLineTone, countWork, type BottomLineTone } from "./bottom-line.ts";
import { splitAuthor } from "./people.ts";
import { railKeyAction, SHEET_QUERY } from "./rail.ts";
import { CopyLink, Person, PersonMark, StatusTile } from "./Person.tsx";
import { MessageText, TranscriptList } from "./Transcript.tsx";
import { groupWork, type WorkGroup } from "./work-groups.ts";
import { usePiSession } from "./usePiSession.ts";

interface ChatSessionProps {
  readonly sessionId: string;
  readonly username: string;
  /** Where the session's state comes from; the fixture page passes fixed data. */
  readonly useSession?: typeof usePiSession;
}

const conversationLabel = (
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

const statusLabel = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Connection failed",
} as const;

const TYPING_IDLE_MS = 1_500;

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

const conversationIdFromLocation = (): number | undefined => {
  const value = new URLSearchParams(window.location.search).get("conversation");
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

export function ChatSession({ sessionId, username, useSession = usePiSession }: ChatSessionProps) {
  const [initialConversationId] = useState(conversationIdFromLocation);
  const session = useSession(sessionId, username, initialConversationId);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const activityToggleRef = useRef<HTMLButtonElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const railCloseRef = useRef<HTMLButtonElement | null>(null);
  const workSwitchRef = useRef<HTMLButtonElement | null>(null);
  const activityCloseRef = useRef<HTMLButtonElement | null>(null);
  const conversationHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const transcriptRef = useRef<HTMLElement | null>(null);
  const pinToLatestRef = useRef(true);
  const renderedConversationRef = useRef<number | undefined>(undefined);
  const transcriptHeightRef = useRef(0);
  const autoScrollingRef = useRef(false);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const autoScrollStartRef = useRef(0);
  const autoScrollTargetRef = useRef(0);
  const autoScrollStartedAtRef = useRef(0);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typingConversationRef = useRef<number | undefined>(undefined);
  const activeConversationId = session.activeConversationId;
  const activeConversation = session.activeConversation;
  const activeSummary = session.conversations.find(({ id }) => id === activeConversationId);
  // A proposal is an issue the agent could take; it has no conversation of its own.
  const proposals = session.workItems.filter((item) => item.status === "proposed");
  const triageConversationId = proposals[0]?.conversationId;
  const workItems = new Map(
    session.workItems
      .filter((item) => item.status !== "proposed")
      .map((item) => [item.conversationId, item]),
  );
  const startProposal = async (issue: number): Promise<void> => {
    if (ROOT_CONVERSATION_ID !== session.activeConversationId) {
      session.openConversation(ROOT_CONVERSATION_ID);
    }
    await session.submitPrompt(ROOT_CONVERSATION_ID, `Start work on issue #${issue}.`);
  };
  const activeWorkItem =
    activeConversationId === undefined ? undefined : workItems.get(activeConversationId);
  const activityCount = Object.keys(session.activity?.tasks ?? {}).length;
  const isConnected = session.status === "connected";
  const canSubmit =
    isConnected && activeConversationId !== undefined && !submitting && draft.trim().length > 0;

  const stopTyping = (): void => {
    if (typingTimeoutRef.current !== undefined) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = undefined;
    const conversationId = typingConversationRef.current;
    typingConversationRef.current = undefined;
    if (conversationId !== undefined) session.setTyping(conversationId, false);
  };

  const updateDraft = (content: string): void => {
    setDraft(content);
    if (!isConnected || activeConversationId === undefined || content.length === 0) {
      stopTyping();
      return;
    }
    if (typingConversationRef.current !== activeConversationId) {
      stopTyping();
      typingConversationRef.current = activeConversationId;
      session.setTyping(activeConversationId, true);
    }
    if (typingTimeoutRef.current !== undefined) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  const stopAutoScroll = (): void => {
    if (autoScrollFrameRef.current !== undefined) cancelAnimationFrame(autoScrollFrameRef.current);
    autoScrollFrameRef.current = undefined;
    autoScrollingRef.current = false;
  };

  const followLatest = (transcript: HTMLElement): void => {
    const target = Math.max(0, transcript.scrollHeight - transcript.clientHeight);
    if (Math.abs(target - transcript.scrollTop) <= 1) {
      transcript.scrollTop = target;
      stopAutoScroll();
      return;
    }
    autoScrollStartRef.current = transcript.scrollTop;
    autoScrollTargetRef.current = target;
    autoScrollStartedAtRef.current = performance.now();
    if (autoScrollFrameRef.current !== undefined) return;
    autoScrollingRef.current = true;
    const step = (time: number): void => {
      const elapsed = time - autoScrollStartedAtRef.current;
      const progress = Math.min(elapsed / 180, 1);
      const eased = progress * progress * (3 - 2 * progress);
      const start = autoScrollStartRef.current;
      const target = autoScrollTargetRef.current;
      transcript.scrollTop = start + (target - start) * eased;
      if (progress >= 1 || Math.abs(target - transcript.scrollTop) <= 1) {
        transcript.scrollTop = target;
        autoScrollFrameRef.current = undefined;
        autoScrollingRef.current = false;
        return;
      }
      autoScrollFrameRef.current = requestAnimationFrame(step);
    };
    autoScrollFrameRef.current = requestAnimationFrame(step);
  };

  useEffect(() => () => stopTyping(), [activeConversationId, isConnected]);

  // The open conversation stays in view in the rail, whichever group it sits in.
  useEffect(() => {
    const current = railRef.current?.querySelector('[aria-current="page"]');
    (current?.closest(".row") ?? current)?.scrollIntoView({ block: "nearest" });
  }, [activeConversationId]);

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript === null) return;

    const conversationChanged = renderedConversationRef.current !== activeConversationId;
    const previousHeight = transcriptHeightRef.current;
    transcriptHeightRef.current = transcript.scrollHeight;
    if (conversationChanged) {
      renderedConversationRef.current = activeConversationId;
      pinToLatestRef.current = true;
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }
    if (!pinToLatestRef.current || transcript.scrollHeight === previousHeight) return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }

    followLatest(transcript);
  });

  useEffect(() => () => stopAutoScroll(), []);

  const openLinkedConversation = useEffectEvent(() => {
    const conversationId = conversationIdFromLocation() ?? ROOT_CONVERSATION_ID;
    if (
      conversationId !== activeConversationId &&
      session.conversations.some(({ id }) => id === conversationId)
    ) {
      session.openConversation(conversationId);
    }
  });

  useEffect(() => {
    const handlePopState = (): void => openLinkedConversation();
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const content = draft.trim();
    if (content.length === 0 || activeConversationId === undefined || !isConnected || submitting) {
      return;
    }
    stopTyping();
    setSubmitting(true);
    try {
      const accepted = await session.submitPrompt(activeConversationId, content);
      if (accepted) setDraft((current) => (current === draft ? "" : current));
    } finally {
      setSubmitting(false);
    }
  };

  const trackTranscriptPosition = (): void => {
    const transcript = transcriptRef.current;
    if (transcript === null || autoScrollingRef.current) return;
    const distanceFromLatest =
      transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
    pinToLatestRef.current = distanceFromLatest <= 48;
  };

  const interruptAutoScroll = (): void => {
    if (autoScrollingRef.current) stopAutoScroll();
  };

  const submitWithKeyboardShortcut = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (
      event.key !== "Enter" ||
      (!event.metaKey && !event.ctrlKey) ||
      event.nativeEvent.isComposing
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const followConversationLink = (
    event: MouseEvent<HTMLAnchorElement>,
    conversationId: number,
  ): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    setRailOpen(false);
    if (conversationId !== session.activeConversationId) {
      window.history.pushState(null, "", event.currentTarget.href);
      session.openConversation(conversationId);
    }
  };

  const compactActivityLayout = (): boolean => window.matchMedia("(width < 75rem)").matches;

  const toggleActivity = (): void => {
    const opening = !activityOpen;
    setActivityOpen(opening);
    if (opening && compactActivityLayout()) {
      requestAnimationFrame(() => activityCloseRef.current?.focus());
    }
  };

  const openRail = (): void => {
    setRailOpen(true);
    requestAnimationFrame(() => railCloseRef.current?.focus());
  };

  const closeRail = (returnFocus = true): void => {
    setRailOpen(false);
    if (returnFocus) requestAnimationFrame(() => workSwitchRef.current?.focus());
  };

  // The sheet closes with Escape, and when the window grows wide enough to show the rail beside the conversation.
  useEffect(() => {
    if (!railOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (railKeyAction(event.key, true) === "close") closeRail();
    };
    const wide = window.matchMedia(SHEET_QUERY);
    const onChange = (): void => {
      if (!wide.matches) setRailOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    wide.addEventListener("change", onChange);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      wide.removeEventListener("change", onChange);
    };
  }, [railOpen]);

  const closeActivity = (): void => {
    setActivityOpen(false);
    requestAnimationFrame(() => activityToggleRef.current?.focus());
  };

  const tone = bottomLineTone(session.workItems, session.status);
  const sentence = bottomLine(session.workItems, session.status);
  const counts = countWork(session.workItems);
  const groups = groupWork(session.conversations, session.workItems);
  const here = hereNow(session.people, username);
  const alsoOpen = here.filter(
    (person) => person.username !== username && person.conversationId === activeConversationId,
  );
  const openBy = (conversationId: number): readonly string[] =>
    session.people
      .filter((person) => person.conversationId === conversationId)
      .map((person) => person.username);

  const conversationRow = (conversation: ConversationSummary, workItem?: WorkItemSummary) => {
    const watchers = openBy(conversation.id);
    return (
      <li
        key={conversation.id}
        className={workItem === undefined ? "row" : `row row--${workItem.status}`}
      >
        <a
          href={`?conversation=${conversation.id}`}
          aria-current={conversation.id === activeConversationId ? "page" : undefined}
          onClick={(event) => followConversationLink(event, conversation.id)}
        >
          {conversationLabel(conversation, workItem, workItems.size > 0)}
        </a>
        {workItem === undefined && watchers.length === 0 ? null : (
          <span className="row-meta">
            {workItem === undefined ? null : <StatusTile status={workItem.status} />}
            {watchers.length === 0 ? null : (
              <span className="row-people" aria-label={`Open for ${watchers.join(", ")}`}>
                {watchers.map((name) => (
                  <span key={name} title={name} className="row-person">
                    <PersonMark name={name} />
                  </span>
                ))}
              </span>
            )}
          </span>
        )}
      </li>
    );
  };

  const proposalRow = (proposal: WorkItemSummary) => (
    <li key={proposal.id} className="row row--proposed proposal">
      <div className="proposal-title">
        <StatusTile status="proposed" wordless />
        <strong>
          #{proposal.issue} {proposal.title}
        </strong>
      </div>
      <p>{proposal.plan}</p>
      <button
        type="button"
        className="primary-button"
        disabled={!isConnected || proposal.issue === undefined}
        onClick={() =>
          proposal.issue === undefined ? undefined : void startProposal(proposal.issue)
        }
      >
        Start
      </button>
    </li>
  );

  const rowsOf = (group: WorkGroup) =>
    group.rows.map((row) =>
      row.kind === "proposal"
        ? proposalRow(row.workItem)
        : conversationRow(row.conversation, row.workItem),
    );

  return (
    <div
      className={`workspace${activityOpen ? " workspace--activity-open" : ""}${railOpen ? " workspace--rail-open" : ""}`}
      data-tone={tone}
    >
      <header className="band">
        <a className="product-link" href="/">
          <span className="product-tile" aria-hidden="true" />
          pi-superagent
        </a>
        <h1 className="visually-hidden">Session</h1>
        {sentence === undefined ? (
          <span className="bottom-line bottom-line--none" />
        ) : (
          <p className="bottom-line" role="status">
            <BottomLineMark tone={tone} />
            <span>{sentence}</span>
          </p>
        )}
        <div className="band-people">
          <ul className="people" aria-label="People in this session">
            {here.map((person) => (
              <li key={person.username}>
                <Person name={person.username} you={person.username === username} />
              </li>
            ))}
          </ul>
          <p
            className={`connection-status connection-status--${session.status}`}
            role="status"
            {...(session.status === "connecting" ? {} : { "data-quiet": "" })}
          >
            {statusLabel[session.status]}
          </p>
        </div>
      </header>

      {session.error === undefined ? null : (
        <p className="session-error" role="alert">
          {session.error}
        </p>
      )}

      <div className="body">
        <aside ref={railRef} className="rail" id="work-rail" aria-label="Work">
          <nav className="conversation-navigation" aria-labelledby="conversations-heading">
            <h2 id="conversations-heading" className="visually-hidden">
              Conversations
            </h2>
            <div className="rail-close">
              <button
                type="button"
                ref={railCloseRef}
                className="quiet-button"
                onClick={() => closeRail()}
              >
                Close
              </button>
            </div>
            {groups.length === 0 ? (
              <p className="rail-empty">No conversations yet.</p>
            ) : (
              groups.map((group) => {
                const containsActive = group.rows.some(
                  (row) =>
                    row.kind === "conversation" && row.conversation.id === activeConversationId,
                );
                const heading = (
                  <>
                    <span>{group.title}</span>
                    <span className="group-count">{group.rows.length}</span>
                  </>
                );
                return group.key === "settled" ? (
                  <details key={group.key} className="group group--settled" open={containsActive}>
                    <summary>{heading}</summary>
                    <ul>{rowsOf(group)}</ul>
                  </details>
                ) : (
                  <section key={group.key} className={`group group--${group.key}`}>
                    <h3>{heading}</h3>
                    <ul>{rowsOf(group)}</ul>
                  </section>
                );
              })
            )}
            <div className="rail-actions">
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  setRailOpen(false);
                  session.createConversation();
                }}
                disabled={!isConnected}
              >
                New conversation
              </button>
            </div>
          </nav>
        </aside>

        <main className="conversation-view">
          <header className="conversation-header">
            <button
              type="button"
              ref={workSwitchRef}
              className="work-switch"
              aria-controls="work-rail"
              aria-expanded={railOpen}
              onClick={() => (railOpen ? closeRail() : openRail())}
            >
              Work
              {counts.waiting === 0 ? null : (
                <span className="work-switch-count">{counts.waiting} waiting</span>
              )}
            </button>
            <div className="conversation-titlebar">
              <h2 ref={conversationHeadingRef} id="transcript-heading" tabIndex={-1}>
                {activeSummary === undefined
                  ? "Conversation"
                  : conversationLabel(activeSummary, activeWorkItem, workItems.size > 0)}
              </h2>
              <div className="conversation-tools">
                <CopyLink />
                <button
                  ref={activityToggleRef}
                  className="quiet-button activity-toggle"
                  type="button"
                  aria-controls="activity-panel"
                  aria-expanded={activityOpen}
                  onClick={toggleActivity}
                >
                  Activity <span aria-hidden="true">{activityCount}</span>
                </button>
              </div>
            </div>
            <div className="conversation-facts">
              {activeWorkItem === undefined ? null : (
                <p className="work-item-links">
                  <StatusTile status={activeWorkItem.status} />
                  {activeWorkItem.issue === undefined ? null : (
                    <a
                      href={`https://github.com/${activeWorkItem.repo}/issues/${activeWorkItem.issue}`}
                    >
                      Issue #{activeWorkItem.issue}
                    </a>
                  )}
                  {activeWorkItem.prUrl === undefined ? null : (
                    <a href={activeWorkItem.prUrl}>Pull request</a>
                  )}
                </p>
              )}
              {alsoOpen.length === 0 ? null : (
                <p className="also-here">
                  <span>Also here</span>
                  {alsoOpen.map((person) => (
                    <Person key={person.username} name={person.username} />
                  ))}
                </p>
              )}
              {activeConversation === undefined ? null : (
                <ConversationDetails conversation={activeConversation} />
              )}
            </div>
          </header>

          <section
            ref={transcriptRef}
            className="transcript"
            aria-labelledby="transcript-heading"
            role="log"
            tabIndex={0}
            onScroll={trackTranscriptPosition}
            onWheel={interruptAutoScroll}
            onTouchStart={interruptAutoScroll}
            onPointerDown={interruptAutoScroll}
          >
            {activeConversation === undefined ? (
              <p className="transcript-empty">Loading conversation…</p>
            ) : activeConversation.entries.length === 0 && activeConversation.live === null ? (
              <p className="transcript-empty">
                Send a message to begin. You can fork the conversation from any user or assistant
                message.
              </p>
            ) : (
              <>
                {activeConversation.earlier ? (
                  <button
                    className="quiet-button transcript-load"
                    type="button"
                    onClick={() => session.loadEarlier(activeConversation.id)}
                  >
                    Load earlier messages
                  </button>
                ) : null}
                <TranscriptList
                  entries={activeConversation.entries}
                  gaps={activeConversation.gaps}
                  tools={activeConversation.tools}
                  runActive={activeConversation.live !== null}
                  viewer={username}
                  onFork={
                    activeConversationId === undefined
                      ? undefined
                      : (entryId) => session.forkConversation(activeConversationId, entryId)
                  }
                  onFillGap={(gap) => session.fillGap(activeConversation.id, gap)}
                />
              </>
            )}

            {activeConversation?.live === null || activeConversation?.live === undefined ? null : (
              <article
                className="transcript-message transcript-message--assistant transcript-message--live"
                aria-busy={activeConversation.live.active}
              >
                <header>
                  <div className="transcript-message-title">
                    <strong>Assistant</strong>
                  </div>
                </header>
                {activeConversation.live.text.length === 0 ? (
                  <p className="responding">Responding…</p>
                ) : (
                  <MessageText text={activeConversation.live.text} />
                )}
                {activeConversation.live.retry === undefined ? null : (
                  <p role="status">Retrying: {activeConversation.live.retry.error}</p>
                )}
              </article>
            )}

            {activeConversation === undefined ||
            activeConversation.compactions.length === 0 ? null : (
              <p className="compaction-status" role="status">
                {compactionStatusText(activeConversation.compactions)}
              </p>
            )}

            {activeConversation?.failure === undefined ? null : (
              <p className="transcript-error" role="alert">
                {activeConversation.failure.kind} failed: {activeConversation.failure.message}
              </p>
            )}

            {activeConversation === undefined || activeConversation.queued.length === 0 ? null : (
              <ol className="transcript-list queued-inputs" aria-label="Queued messages">
                {activeConversation.queued.map((input) => {
                  const authored = splitAuthor(input.text);
                  const own = authored.author !== undefined && authored.author === username;
                  return (
                    <li key={input.submissionId}>
                      <article
                        className={`transcript-message transcript-message--user transcript-message--queued${own ? " transcript-message--own" : ""}`}
                      >
                        <header>
                          <div className="transcript-message-title">
                            {authored.author === undefined ? null : (
                              <PersonMark name={authored.author} />
                            )}
                            <strong>{authored.author ?? "User"}</strong>
                            {own ? <span className="person-you">you</span> : null}
                            <span>Queued</span>
                          </div>
                        </header>
                        <MessageText text={authored.text} />
                      </article>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          <form className="prompt-bar" onSubmit={submit}>
            <label className="visually-hidden" htmlFor="prompt">
              Message
            </label>
            <textarea
              id="prompt"
              name="prompt"
              rows={2}
              maxLength={MAX_PROMPT_CHARACTERS}
              value={draft}
              placeholder="Send a message…"
              onChange={(event) => updateDraft(event.currentTarget.value)}
              onKeyDown={submitWithKeyboardShortcut}
              aria-keyshortcuts="Meta+Enter Control+Enter"
              disabled={!isConnected || activeConversationId === undefined}
            />
            <button type="submit" className="primary-button" disabled={!canSubmit}>
              {submitting ? "Sending…" : "Send"}
            </button>
            <p className="typing-indicator" aria-live="polite">
              {typingLabel(activeConversation?.typing ?? [])}
            </p>
          </form>
        </main>

        <ActivityPanel
          graph={session.activity}
          activeConversationId={activeConversationId}
          onClose={closeActivity}
          closeButtonRef={activityCloseRef}
          onOpenConversation={(conversationId) => {
            if (conversationId !== session.activeConversationId) {
              window.history.pushState(null, "", `?conversation=${conversationId}`);
              session.openConversation(conversationId);
            }
            if (compactActivityLayout()) {
              setActivityOpen(false);
              requestAnimationFrame(() => conversationHeadingRef.current?.focus());
            }
          }}
        />
      </div>
    </div>
  );
}

function BottomLineMark({ tone }: { readonly tone: BottomLineTone }) {
  return (
    <svg className="bottom-line-mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {tone === "waiting" ? (
        <path d="M8 1.5L14.5 8 8 14.5 1.5 8z" />
      ) : tone === "lost" ? (
        <path d="M2 2l12 12M14 2L2 14" />
      ) : (
        <path d="M2 8h12M2 4h12M2 12h12" />
      )}
    </svg>
  );
}

/** Everyone present once, the viewer included even before the server lists them. */
function hereNow(people: readonly Participant[], viewer: string): readonly Participant[] {
  const seen = new Map<string, Participant>();
  for (const person of people) if (!seen.has(person.username)) seen.set(person.username, person);
  if (!seen.has(viewer)) seen.set(viewer, { username: viewer });
  const everyone = [...seen.values()];
  return [
    ...everyone.filter((person) => person.username === viewer),
    ...everyone.filter((person) => person.username !== viewer),
  ];
}

function ConversationDetails({ conversation }: { readonly conversation: ConversationSnapshot }) {
  const agent = conversation.agent;
  const totals = usageTotals(conversation.usage);
  const model =
    agent?.model === undefined
      ? "Provider default"
      : `${agent.model.provider}/${agent.model.modelId}`;
  const tools =
    agent?.tools === undefined
      ? "Host default"
      : Array.isArray(agent.tools)
        ? agent.tools.length === 0
          ? "None"
          : agent.tools.join(", ")
        : `Host default except ${agent.tools.remove.join(", ")}`;

  return (
    <details className="runtime">
      <summary>Runtime</summary>
      <section className="runtime-information" aria-label="Runtime information">
        <dl>
          <div className="runtime-primary">
            <RuntimeDatum label="Model" value={model} />
            <RuntimeDatum label="Thinking" value={agent?.thinkingLevel ?? "off"} />
            <RuntimeDatum label="Tokens" value={totals.tokens.toLocaleString()} />
            <RuntimeDatum label="Cost" value={formatCost(totals.cost)} />
          </div>
          <div className="runtime-tools">
            <dt>Tools:</dt>
            <dd>{tools}</dd>
          </div>
        </dl>
      </section>
    </details>
  );
}

function RuntimeDatum({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div>
      <dt>{label}:</dt>
      <dd>{value}</dd>
    </div>
  );
}

function usageTotals(usage: ConversationSnapshot["usage"]): { tokens: number; cost: number } {
  let tokens = 0;
  let cost = 0;
  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const value of Object.values(bucket)) {
      tokens += value.totalTokens;
      cost += value.cost.total;
    }
  }
  return { tokens, cost };
}

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const formatCost = (cost: number): string => costFormatter.format(cost);

function compactionStatusText(compactions: ConversationSnapshot["compactions"]): string {
  return compactions.some(({ blocking }) => blocking)
    ? "Compacting context before responding…"
    : "Compacting context in the background…";
}
