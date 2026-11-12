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
import { MAX_PROMPT_CHARACTERS, ROOT_CONVERSATION_ID } from "../protocol.ts";
import type { ConversationSnapshot } from "./session-state.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { bottomLine, bottomLineTone } from "./bottom-line.ts";
import { CopyLink } from "./CopyLink.tsx";
import { PeopleStrip, PersonMark, PersonName } from "./PersonMark.tsx";
import { sameName, splitAuthor } from "./people.ts";
import { MessageText, TranscriptList } from "./Transcript.tsx";
import { usePiSession } from "./usePiSession.ts";
import { conversationLabel, WorkBoard, WorkItemStatus } from "./WorkBoard.tsx";

interface ChatSessionProps {
  readonly sessionId: string;
  readonly username: string;
  /** Where the session's state comes from; the fixture page passes fixed data. */
  readonly useSession?: typeof usePiSession;
}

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
  const [boardOpen, setBoardOpen] = useState(false);
  const boardToggleRef = useRef<HTMLButtonElement | null>(null);
  const boardCloseRef = useRef<HTMLButtonElement | null>(null);
  const activityToggleRef = useRef<HTMLButtonElement | null>(null);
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
    if (conversationId !== session.activeConversationId) {
      window.history.pushState(null, "", event.currentTarget.href);
      session.openConversation(conversationId);
    }
    // On a narrow screen the board is a sheet over the conversation: choosing one closes it.
    setBoardOpen(false);
    if (compactBoardLayout()) requestAnimationFrame(() => conversationHeadingRef.current?.focus());
  };

  const compactBoardLayout = (): boolean => window.matchMedia("(width < 64rem)").matches;

  const toggleBoard = (): void => {
    const opening = !boardOpen;
    setBoardOpen(opening);
    if (opening) requestAnimationFrame(() => boardCloseRef.current?.focus());
  };

  const closeBoard = (): void => {
    setBoardOpen(false);
    boardToggleRef.current?.focus();
  };

  // After an action in the sheet, close it and put focus on the conversation, as choosing a link does.
  const leaveBoard = (): void => {
    setBoardOpen(false);
    if (compactBoardLayout()) requestAnimationFrame(() => conversationHeadingRef.current?.focus());
  };

  const closeBoardOnEscape = useEffectEvent((event: globalThis.KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    setBoardOpen(false);
    boardToggleRef.current?.focus();
  });

  // While the sheet is open, Escape closes it wherever focus is.
  useEffect(() => {
    if (!boardOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => closeBoardOnEscape(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [boardOpen]);

  const compactActivityLayout = (): boolean => window.matchMedia("(width < 75rem)").matches;

  const toggleActivity = (): void => {
    const opening = !activityOpen;
    setActivityOpen(opening);
    if (opening && compactActivityLayout()) {
      requestAnimationFrame(() => activityCloseRef.current?.focus());
    }
  };

  const closeActivity = (): void => {
    setActivityOpen(false);
    requestAnimationFrame(() => activityToggleRef.current?.focus());
  };

  const hereNames = [
    ...new Set(
      session.people
        .filter(({ conversationId }) => conversationId === activeConversationId)
        .map(({ username }) => username),
    ),
  ];
  const line = bottomLine(session.workItems, session.status);
  const tone = bottomLineTone(session.workItems, session.status);
  const workCount = session.workItems.filter(({ status }) => status !== "closed").length;

  return (
    <div
      className={`session-workspace${activityOpen ? " session-workspace--activity-open" : ""}${boardOpen ? " session-workspace--board-open" : ""}`}
    >
      <h1 className="visually-hidden">Session</h1>
      <div className="session-top">
        {line === undefined ? null : (
          <p className={`bottom-line bottom-line--${tone}`} role="status">
            {line}
          </p>
        )}

        <header className="masthead">
          <a className="product-link" href="/">
            pi-superagent
          </a>
          <button
            ref={boardToggleRef}
            className="button button--quiet board-toggle"
            type="button"
            aria-controls="work-board"
            aria-expanded={boardOpen}
            onClick={toggleBoard}
          >
            Work <span className="num">{workCount}</span>
          </button>
          <PeopleStrip people={session.people} viewer={username} />
          <p className={`connection-status${isConnected ? " visually-hidden" : ""}`} role="status">
            {statusLabel[session.status]}
          </p>
        </header>

        {session.error === undefined ? null : (
          <p className="session-error" role="alert">
            {session.error}
          </p>
        )}
      </div>

      <div className="session-board">
        <WorkBoard
          id="work-board"
          conversations={session.conversations}
          workItems={session.workItems}
          people={session.people}
          viewer={username}
          activeConversationId={activeConversationId}
          connected={isConnected}
          onFollow={followConversationLink}
          onCreate={() => {
            session.createConversation();
            leaveBoard();
          }}
          onStartProposal={(issue) => {
            void startProposal(issue);
            leaveBoard();
          }}
          onClose={closeBoard}
          closeRef={boardCloseRef}
        />
      </div>
      <button
        className="board-scrim"
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={closeBoard}
      />

      <main className="conversation-view">
        <header className="conversation-header">
          <div className="conversation-heading-row">
            <h2 ref={conversationHeadingRef} id="transcript-heading" tabIndex={-1}>
              {activeSummary === undefined
                ? "Conversation"
                : conversationLabel(activeSummary, activeWorkItem, workItems.size > 0)}
            </h2>
            <div className="conversation-actions">
              <CopyLink conversationId={activeConversationId} />
              <button
                ref={activityToggleRef}
                className="button button--quiet activity-toggle"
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
                <WorkItemStatus workItem={activeWorkItem} />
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
            {hereNames.length === 0 ? null : (
              <p className="here-now">
                <span className="here-label">Open here</span>
                {hereNames.map((name) => (
                  <PersonName key={name} name={name} you={sameName(name, username)} />
                ))}
              </p>
            )}
          </div>
          {activeConversation === undefined ? null : (
            <ConversationDetails conversation={activeConversation} />
          )}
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
                  className="text-button transcript-load"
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
                  <strong className="transcript-author">
                    <span>Assistant</span>
                  </strong>
                </div>
                <button
                  className="text-button transcript-fork transcript-fork--placeholder"
                  type="button"
                  aria-hidden="true"
                  tabIndex={-1}
                  disabled
                >
                  Fork
                </button>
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
                const { author, text } = splitAuthor(input.text);
                const own = author !== undefined && sameName(author, username);
                return (
                  <li key={input.submissionId}>
                    <article
                      className={`transcript-message transcript-message--user transcript-message--queued${own ? " transcript-message--own" : ""}`}
                    >
                      <header>
                        <div className="transcript-message-title">
                          <strong className="transcript-author">
                            {author === undefined ? null : <PersonMark name={author} size="sm" />}
                            <span>{author ?? "User"}</span>
                            {own ? <span className="person-you">you</span> : null}
                          </strong>
                          <span className="queued-note">Queued</span>
                        </div>
                      </header>
                      <MessageText text={text} />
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
            rows={3}
            maxLength={MAX_PROMPT_CHARACTERS}
            value={draft}
            placeholder="Send a message…"
            onChange={(event) => updateDraft(event.currentTarget.value)}
            onKeyDown={submitWithKeyboardShortcut}
            aria-keyshortcuts="Meta+Enter Control+Enter"
            disabled={!isConnected || activeConversationId === undefined}
          />
          <button type="submit" className="button button--primary" disabled={!canSubmit}>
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
  );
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
    <section className="runtime-information" aria-label="Runtime information">
      <details>
        <summary>Runtime</summary>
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
      </details>
    </section>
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
