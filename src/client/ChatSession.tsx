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
  ROOT_CONVERSATION_ID,
  type WorkItemSummary,
  type WorkStatus,
} from "../protocol.ts";
import type { ConversationSnapshot } from "./session-state.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { bottomLine } from "./bottom-line.ts";
import { PersonMark } from "./PersonMark.tsx";
import { AuthorLabel, MessageText, splitAuthor, TranscriptList } from "./Transcript.tsx";
import { usePiSession } from "./usePiSession.ts";

interface ChatSessionProps {
  readonly sessionId: string;
  readonly username: string;
  /** Where the session's state comes from; the fixture page passes fixed data. */
  readonly useSession?: typeof usePiSession;
}

const workStatusLabel: Record<WorkStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  "needs-human": "Needs you",
  failed: "Failed",
  closed: "Closed",
  proposed: "Proposed",
};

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
  const line = bottomLine(session.workItems, session.status);
  const waitingCount = session.workItems.filter(({ status }) =>
    ["needs-human", "failed", "proposed", "done"].includes(status),
  ).length;
  const hereNow = [
    username,
    ...new Set(session.people.map((person) => person.username).filter((name) => name !== username)),
  ];
  const teammatesIn = (conversationId: number): string[] => [
    ...new Set(
      session.people
        .filter(
          (person) => person.conversationId === conversationId && person.username !== username,
        )
        .map((person) => person.username),
    ),
  ];
  const itemOf = (conversation: ConversationSummary): WorkItemSummary | undefined =>
    workItems.get(conversation.id);
  const waitsFor = session.conversations.filter((conversation) => {
    const status = itemOf(conversation)?.status;
    return status === "needs-human" || status === "failed" || status === "done";
  });
  const inMotion = session.conversations.filter((conversation) => {
    const status = itemOf(conversation)?.status;
    return status === "running" || status === "queued";
  });
  const settled = session.conversations.filter(
    (conversation) => itemOf(conversation)?.status === "closed",
  );
  const chats = session.conversations.filter((conversation) => itemOf(conversation) === undefined);
  const conversationRow = (conversation: ConversationSummary) => {
    const others = teammatesIn(conversation.id);
    return (
      <li key={conversation.id}>
        <a
          href={`?conversation=${conversation.id}`}
          aria-current={conversation.id === activeConversationId ? "page" : undefined}
          onClick={(event) => followConversationLink(event, conversation.id)}
        >
          {conversationLabel(conversation, itemOf(conversation), workItems.size > 0)}
        </a>
        <WorkItemStatus workItem={itemOf(conversation)} />
        {others.length === 0 ? null : (
          <span className="conversation-people">
            {others.map((name) => (
              <PersonMark key={name} username={name} />
            ))}
          </span>
        )}
      </li>
    );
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
  };

  const alsoHere = activeConversationId === undefined ? [] : teammatesIn(activeConversationId);
  // Closed on phones, where its summary is the way in; always open once the window is wide.
  const [allWorkOpen, setAllWorkOpen] = useState(false);
  useLayoutEffect(() => {
    const wide = window.matchMedia("(width >= 44rem)");
    setAllWorkOpen(wide.matches);
    const opensWhenWide = (event: MediaQueryListEvent): void => {
      if (event.matches) setAllWorkOpen(true);
    };
    wide.addEventListener("change", opensWhenWide);
    return () => wide.removeEventListener("change", opensWhenWide);
  }, []);
  const [copied, setCopied] = useState<"copied" | "failed">();
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(copiedTimeoutRef.current);
    };
  }, []);
  const copyLink = (): void => {
    if (activeConversationId === undefined) return;
    const url = new URL(window.location.href);
    url.search = `?conversation=${activeConversationId}`;
    url.hash = "";
    void (async () => {
      let outcome: "copied" | "failed" = "copied";
      try {
        if (navigator.clipboard === undefined) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(url.toString());
      } catch {
        outcome = "failed";
      }
      if (!mountedRef.current) return;
      setCopied(outcome);
      clearTimeout(copiedTimeoutRef.current);
      copiedTimeoutRef.current = setTimeout(() => setCopied(undefined), 2_000);
    })();
  };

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

  return (
    <div className={`session-workspace${activityOpen ? " session-workspace--activity-open" : ""}`}>
      <aside className="session-sidebar">
        {line === undefined ? null : (
          <p
            className={`bottom-line${session.status === "failed" ? " bottom-line--offline" : waitingCount > 0 ? " bottom-line--waiting" : ""}`}
            role="status"
          >
            {line}
          </p>
        )}
        <header className="session-header">
          <a className="product-link" href="/">
            pi-superagent
          </a>
          <h1 className="visually-hidden">Session</h1>
          <p
            className={`connection-status${isConnected ? " connection-status--connected" : ""}`}
            role="status"
          >
            {statusLabel[session.status]}
          </p>
          <section className="people" aria-labelledby="people-heading">
            <h2 id="people-heading" className="visually-hidden">
              Here now
            </h2>
            <ul>
              {hereNow.map((name) => (
                <li key={name} title={name === username ? `${name} (you)` : name}>
                  <PersonMark username={name} self={name === username} />
                  {name === username ? <span>{name} (you)</span> : null}
                </li>
              ))}
            </ul>
          </section>
        </header>

        {session.error === undefined ? null : (
          <p className="session-error" role="alert">
            {session.error}
          </p>
        )}

        <details
          className="all-work"
          open={allWorkOpen}
          onToggle={(event) => setAllWorkOpen(event.currentTarget.open)}
        >
          <summary>All work</summary>
          <nav className="conversation-navigation" aria-label="Conversations">
            <div className="conversation-list" tabIndex={0}>
              {session.conversations.length === 0 && proposals.length === 0 ? (
                <p className="conversation-list-empty">No conversations yet.</p>
              ) : null}
              {waitsFor.length === 0 && proposals.length === 0 ? null : (
                <section
                  className="conversation-group conversation-group--waits"
                  aria-labelledby="waits-heading"
                >
                  <h2 id="waits-heading">Waits for you</h2>
                  <ul>
                    {waitsFor.map(conversationRow)}
                    {proposals.map((proposal) => (
                      <li className="proposal" key={proposal.id}>
                        <span className="work-status work-status--proposed">
                          <span className="work-status-glyph" aria-hidden="true" />
                          {workStatusLabel.proposed}
                        </span>
                        <strong>
                          <span className="mono">#{proposal.issue}</span> {proposal.title}
                        </strong>
                        <p>{proposal.plan}</p>
                        <button
                          className="resolve"
                          type="button"
                          disabled={!isConnected || proposal.issue === undefined}
                          onClick={() =>
                            proposal.issue === undefined
                              ? undefined
                              : void startProposal(proposal.issue)
                          }
                        >
                          Start
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {inMotion.length === 0 ? null : (
                <section className="conversation-group" aria-labelledby="motion-heading">
                  <h2 id="motion-heading">In motion</h2>
                  <ul>{inMotion.map(conversationRow)}</ul>
                </section>
              )}
              <section className="conversation-group" aria-labelledby="chats-heading">
                <div className="conversation-group-header">
                  <h2 id="chats-heading">Conversations</h2>
                  <button
                    className="new-conversation"
                    type="button"
                    onClick={session.createConversation}
                    disabled={!isConnected}
                  >
                    New conversation
                  </button>
                </div>
                {chats.length === 0 ? null : <ul>{chats.map(conversationRow)}</ul>}
              </section>
              {settled.length === 0 ? null : (
                <details
                  className="conversation-group conversation-group--settled"
                  open={settled.some(({ id }) => id === activeConversationId) ? true : undefined}
                >
                  <summary>
                    <h2 id="settled-heading">Settled</h2>
                    <span className="mono">{settled.length}</span>
                  </summary>
                  <ul>{settled.map(conversationRow)}</ul>
                </details>
              )}
            </div>
          </nav>
        </details>
      </aside>

      <main className="conversation-view">
        <header className="conversation-header">
          <div className="conversation-titlebar">
            <h2 ref={conversationHeadingRef} id="transcript-heading" tabIndex={-1}>
              {activeSummary === undefined
                ? "Conversation"
                : conversationLabel(activeSummary, activeWorkItem, workItems.size > 0)}
            </h2>
            <button
              ref={activityToggleRef}
              className="activity-toggle"
              type="button"
              aria-controls="activity-panel"
              aria-expanded={activityOpen}
              onClick={toggleActivity}
            >
              Activity{" "}
              <span className="mono" aria-hidden="true">
                {activityCount}
              </span>
            </button>
            {activeConversationId === undefined ? null : (
              <button className="copy-link" type="button" onClick={copyLink}>
                {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy link"}
              </button>
            )}
          </div>
          {activeWorkItem === undefined ? null : (
            <p className="work-item-links">
              <WorkItemStatus workItem={activeWorkItem} />
              {activeWorkItem.issue === undefined ? null : (
                <>
                  {" "}
                  <a
                    href={`https://github.com/${activeWorkItem.repo}/issues/${activeWorkItem.issue}`}
                  >
                    Issue <span className="mono">#{activeWorkItem.issue}</span>
                  </a>
                </>
              )}
              {activeWorkItem.prUrl === undefined ? null : (
                <>
                  {" · "}
                  <a href={activeWorkItem.prUrl}>Pull request</a>
                </>
              )}
            </p>
          )}
          {activeConversationId === undefined || alsoHere.length === 0 ? null : (
            <p className="also-here">
              Also here:{" "}
              {alsoHere.map((name, index) => (
                <span className="also-here-person" key={name}>
                  <PersonMark username={name} />
                  {name}
                  {index === alsoHere.length - 1 ? "" : ", "}
                </span>
              ))}
            </p>
          )}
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
                  <strong>Assistant</strong>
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
                const queued = splitAuthor(input.text);
                return (
                  <li key={input.submissionId}>
                    <article
                      className={`transcript-message transcript-message--user transcript-message--queued${queued.author !== undefined && queued.author === username ? " transcript-message--own" : ""}`}
                    >
                      <header>
                        <div className="transcript-message-title">
                          <AuthorLabel author={queued.author} viewer={username} />
                          <span>Queued</span>
                        </div>
                      </header>
                      <MessageText text={queued.text} />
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
          <button className="primary" type="submit" disabled={!canSubmit}>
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

function WorkItemStatus({ workItem }: { readonly workItem: WorkItemSummary | undefined }) {
  if (workItem === undefined) return null;
  return (
    <span className={`work-status work-status--${workItem.status}`}>
      <span className="work-status-glyph" aria-hidden="true" />
      {workStatusLabel[workItem.status]}
    </span>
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
    <details className="runtime-details">
      <summary>
        Runtime <span className="mono">{model}</span>
      </summary>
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
