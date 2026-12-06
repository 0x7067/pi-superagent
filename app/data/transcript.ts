import type { Result } from "../app.contract.d.ts";
import { parseQuotedReply, type QuotedMessage } from "../shared/client/quote.ts";
import type { ConversationSnapshot } from "../shared/client/session-state.ts";
import {
  carriesWords,
  isRelay,
  splitParagraphs,
  transcriptRows,
} from "../shared/client/transcript-rows.ts";
import {
  activePhraseOf,
  type CapsuleToolInput,
  stepPlace,
  stepVerb,
  summarizeWorkCapsule,
  toolTarget,
} from "../shared/client/work-capsules.ts";
import { voiceLength } from "../shared/voice-recording.ts";
import { textPrefix } from "../shared/display-text.ts";
import { plainText } from "../shared/said.ts";
import { recordOf } from "./http.ts";
import { photosOf } from "./images.ts";
import { replyBlocks } from "./reply.ts";

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

const compactionLabel = (compactions: ConversationSnapshot["compactions"]): string =>
  compactions.length === 0
    ? ""
    : compactions.some(({ blocking }) => blocking)
      ? "Compacting context before responding…"
      : "Compacting context in the background…";

const firstLine = (text: string, limit = 90): string =>
  textPrefix(text.split("\n")[0] ?? "", limit);

const initialChar = (name: string): string => {
  const first = name.trim().codePointAt(0);
  return first === undefined ? "•" : String.fromCodePoint(first).toUpperCase();
};

const linesOf = (prefix: string, paragraphs: readonly string[]) =>
  paragraphs.map((text, idx) => ({ key: `${prefix}-${idx}`, idx, text }));

const clipped = (words: string, limit = 120): string => {
  const line = words.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${textPrefix(line, limit).trimEnd()}…` : line;
};

const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;
const HOST_REPORT = /^\[((?:subagent|superagent) [^\]\n]{0,200})\]\s*/;

const eventOf = (
  label: string,
  said: string,
): { label: string; tone: "ready" | "failed" | ""; text: string; url: string } => {
  const ready = /^ready for review:\s*(https?:\/\/\S+)$/.exec(said);
  if (ready !== null) {
    return { label, tone: "ready", text: "Ready for review", url: ready[1] ?? "" };
  }
  const failed = /^failed:\s*/.exec(said);
  if (failed !== null)
    return { label, tone: "failed", text: said.slice(failed[0].length), url: "" };
  return { label, tone: "", text: said, url: "" };
};

/** A person's words without the quote they answer: the quote a message opens with, and its remaining paragraphs. */
const withoutQuote = (
  paragraphs: readonly string[],
): { quote: QuotedMessage | undefined; paragraphs: string[] } => {
  const quote = parseQuotedReply(paragraphs[0] ?? "");
  return quote === undefined
    ? { quote, paragraphs: [...paragraphs] }
    : {
        quote,
        paragraphs: paragraphs.slice(1).filter((paragraph) => paragraph !== ""),
      };
};

const queuedOf = (
  active: ConversationSnapshot | undefined,
  who: string,
): Result<"follow">["queued"] =>
  (active?.queued ?? []).map(({ submissionId, text, images }) => {
    const speaker = SPEAKER.exec(text);
    const author = speaker?.[1] ?? who;
    const key = String(submissionId);
    const spoken = withoutQuote(
      splitParagraphs(speaker === null ? text : text.slice(speaker[0].length)),
    );
    return {
      key,
      author,
      initial: initialChar(author),
      mine: author === who,
      quoteAuthor: spoken.quote?.author ?? "",
      quoteText: spoken.quote?.text ?? "",
      lines: linesOf(`q-${key}`, spoken.paragraphs),
      photos: photosOf(`q-${key}`, images),
    };
  });

/** A span as plain time, to the unit a person reads: "42 s", "13 min", "1 h 6 min". Never raw milliseconds. */
const durationLabel = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
};

/**
 * Why a turn failed, after the footer's one red word "Failed": what happened and what the person can do, in the
 * product's own voice. A provider's error is read for the few causes a person acts on (usage ran out, the provider
 * refused the key, it was busy), and the model is never named. The raw text stays one tap inside the turn's
 * disclosure, so the footer never shouts a provider's error at a reader.
 */
const FAILURE_LINES: ReadonlyArray<readonly [RegExp, string]> = [
  [/quota|insufficient|billing|credit|usage limit/iu, "out of usage for now"],
  [/\b429\b|rate.?limit|too many requests/iu, "too many requests at once"],
  [
    /\b40[13]\b|unauthori[sz]ed|forbidden|api key|invalid.*key/iu,
    "the provider refused the workspace's key",
  ],
  [/overloaded|\b5\d\d\b|unavailable|timed? ?out/iu, "the provider was busy"],
];
const HEAD_LINES: Readonly<Record<string, string>> = {
  "The model request failed": "no answer came back",
  "No model is available": "no model is set up for this workspace",
  "The run was aborted": "it was stopped",
  "The server stopped while the model was answering": "the server restarted mid-answer",
};
const failureHeadline = (message: string): string => {
  const split = message.indexOf(": ");
  const head = (split === -1 ? message : message.slice(0, split)).trim();
  const detail = split === -1 ? "" : message.slice(split + 2);
  const known = FAILURE_LINES.find(([pattern]) => pattern.test(detail));
  if (known !== undefined) return known[1];
  const line = HEAD_LINES[head] ?? head;
  return `${line.charAt(0).toLowerCase()}${line.slice(1)}`;
};

const messagesOf = (
  active: ConversationSnapshot | undefined,
  who: string,
  failure: ConversationSnapshot["failure"],
): {
  messages: Result<"follow">["entries"];
  gapEnd: number;
  runningTurn: number;
  runningVerb: string;
} => {
  const gaps = active?.gaps ?? [];
  const rows = transcriptRows(active?.entries ?? [], active?.tools ?? [], active?.live != null, {
    now: 0,
    formatTimes: false,
    gaps,
  });
  const messages: Result<"follow">["entries"] = [];
  let next = 0;
  let before = 0;
  // The turn the person's last input opened, and what its entries did: the footer's label is built from these.
  let turnId = 0;
  const turnWork = new Map<number, CapsuleToolInput[]>();
  // Each row's own work, step by step, as its capsule draws it.
  const rowWork = new Map<number, CapsuleToolInput[]>();
  const turnDrawn = new Set<number>();
  // What the person asked to open each turn, so a failed turn can be asked again as it was.
  const turnAsked = new Map<number, string>();
  // A failure the run reported belongs to the turn it stopped: the last one, whose footer carries it.
  const failingTurn =
    failure === undefined ? 0 : (rows.findLast((row) => row.turn !== undefined)?.turn?.number ?? 0);
  for (const row of rows) {
    const gap = gaps[next];
    const gapBefore = gap !== undefined && gap.after < row.id ? gap.after : 0;
    if (gapBefore !== 0) next += 1;
    let paragraphs = [...row.paragraphs];
    let author = "";
    let quoteAuthor = "";
    let quoteText = "";
    let role: string = row.role;
    let label = row.label;
    let detail = row.detail;
    let url = "";
    if (row.role === "failure") {
      role = "note";
      detail = "failed";
    }
    // A person's answer to an approval card: a quiet stamp of Allowed, Always allowed or Denied, and what was decided.
    if (row.decided !== undefined) {
      role = "decided";
      label =
        row.decided.decision === "denied"
          ? "Denied"
          : row.decided.savedRule === true
            ? "Always allowed"
            : "Allowed";
      detail = row.decided.title;
      paragraphs = [];
    }
    if (row.role === "user" && paragraphs[0] !== undefined) {
      const spoken = SPEAKER.exec(paragraphs[0]);
      const reported = spoken === null ? HOST_REPORT.exec(paragraphs[0]) : null;
      if (spoken !== null) {
        author = spoken[1] ?? "";
        paragraphs[0] = paragraphs[0].slice(spoken[0].length);
        paragraphs = paragraphs.filter((paragraph) => paragraph !== "");
      } else if (reported !== null) {
        role = "note";
        const event = eventOf(reported[1] ?? "", paragraphs[0].slice(reported[0].length));
        label = event.label;
        detail = event.tone;
        url = event.url;
        paragraphs = [event.text, ...paragraphs.slice(1)].filter((paragraph) => paragraph !== "");
      }
    }
    if (role === "user") {
      const spoken = withoutQuote(paragraphs);
      if (spoken.quote !== undefined) {
        quoteAuthor = spoken.quote.author;
        quoteText = spoken.quote.text;
        paragraphs = spoken.paragraphs;
      }
    }
    const relayStrings: string[] = [];
    // The bot handed the person the browser's screen: the row offers Take over, with what to do there.
    let takeOver: string | undefined;
    // The triggers the bot made: each one's URL, and the key and email address its result's details carry for the person
    // alone.
    const triggers: Result<"follow">["entries"][number]["triggers"] = [];
    const connectCards: Result<"follow">["entries"][number]["connectCards"] = [];
    // The pages the bot published to show here: each draws inside the row, from the Library, while it is still embedded.
    const embeds: Result<"follow">["entries"][number]["embeds"] = [];
    const capsuleInputs: Array<{
      name: string;
      status: (typeof row.executions)[number]["status"];
      args: Record<string, unknown>;
    }> = [];
    // A person's input opens a turn: everything drawn after it belongs to the same footer.
    if (row.turnStart === true) turnId = row.id;
    const tools: Result<"follow">["entries"][number]["tools"] = [];
    for (const execution of row.executions) {
      const {
        time: _time,
        paragraphs: outParagraphs,
        diagnostics: execDiags,
        images: shown,
        ...rest
      } = execution;
      const args = recordOf(execution.args);
      if (isRelay(execution)) {
        relayStrings.push("subagent");
        continue;
      }
      if (execution.name === TAKE_OVER_TOOL && execution.status === "completed")
        takeOver ??= typeof args.reason === "string" ? args.reason : "";
      if (execution.name === CREATE_TRIGGER_TOOL && execution.status === "completed") {
        const made = recordOf(execution.details);
        if (typeof made.url === "string" && typeof made.key === "string" && made.key !== "")
          triggers.push({
            card: `${row.id}-${triggers.length}`,
            url: made.url,
            key: made.key,
            email: typeof made.email === "string" ? made.email : "",
          });
      }
      if (execution.name === PUBLISH_PAGE_TOOL && execution.status === "completed") {
        const published = recordOf(execution.details);
        if (
          published.embed === true &&
          typeof published.id === "string" &&
          !embeds.some(({ item }) => item === published.id)
        )
          embeds.push({ card: `${row.id}-${embeds.length}`, item: published.id });
      }
      if (execution.name === "request_app" && execution.status === "completed") {
        const requested = recordOf(execution.details);
        if (
          typeof requested.app === "string" &&
          /^[a-z][a-z0-9_-]{0,19}$/u.test(requested.app) &&
          typeof requested.title === "string" &&
          typeof requested.line === "string"
        ) {
          if (!connectCards.some(({ app }) => app === requested.app)) {
            connectCards.push({ app: requested.app, title: requested.title, line: requested.line });
          }
          // The card itself is this tool's visible result.
          continue;
        }
      }
      const idx = tools.length;
      const summary = toolTarget(args);
      const reason = firstLine(outParagraphs[0] ?? execDiags[0]?.message ?? "");
      capsuleInputs.push({ name: execution.name, status: execution.status, args });
      tools.push({
        ...rest,
        key: `${row.id}-${idx}-${execution.callId}`,
        idx,
        verb: stepVerb(execution.name, execution.status, summary),
        // Where it ran, once the turn's work is read: a laptop's step names its machine.
        where: "",
        lines: linesOf(`t-${row.id}-${idx}`, outParagraphs),
        photos: photosOf(`t-${row.id}-${idx}`, shown),
        diagnostics: execDiags.map((d, dIdx) => ({ key: `${dIdx}`, ...d })),
        summary,
        reason: execution.status === "failed" ? reason : "",
      });
    }
    turnWork.set(turnId, [...(turnWork.get(turnId) ?? []), ...capsuleInputs]);
    rowWork.set(row.id, capsuleInputs);
    // A row that stays readable and draws a capsule already tells the turn's work: the footer would repeat it.
    if (capsuleInputs.length > 0 && (carriesWords(row) || row.turn !== undefined))
      turnDrawn.add(turnId);
    const turn = row.turn;
    const turnFailure = turn !== undefined && turn.number === failingTurn ? failure : undefined;
    const turnStopped = turnFailure?.stopped === true;
    const toolsRunning = tools.some(({ status }) => status === "running" || status === "waiting");
    const toolsFailed = tools.some(({ status }) => status === "failed");
    const prevAt = before;
    if (row.at !== 0) before = row.at;
    // A fork of a message takes the history up to it: a tool result, a tool call alone, or a line the host wrote has
    // no message of its own to fork.
    const forkable =
      row.id > 0 &&
      (role === "user" || role === "assistant") &&
      label !== "" &&
      detail !== "Tool request";
    if (role === "user" && row.turnStart === true) turnAsked.set(turnId, paragraphs.join("\n\n"));
    messages.push({
      id: row.id,
      entryIds: [...row.entryIds],
      role,
      label,
      detail,
      text: row.text,
      quoteAuthor,
      quoteText,
      lines: linesOf(`m-${row.id}`, paragraphs),
      blocks: role === "assistant" ? replyBlocks(row.text, paragraphs) : [],
      photos: photosOf(`m-${row.id}`, row.images),
      voice: row.voice === undefined ? "" : voiceLength(row.voice.seconds),
      fromPage: row.page?.title ?? "",
      author,
      speakerName: row.speaker?.name ?? "",
      speakerPicture: row.speaker?.picture ?? "",
      quoteBody: role === "assistant" ? quotablePlain(row.text) : paragraphs.join("\n\n"),
      initial: initialChar(author === "" ? who : author),
      mine: role === "user" && (author === "" || author === who),
      tools,
      toolsRunning,
      toolsFailed,
      relays: linesOf(`r-${row.id}`, relayStrings),
      toolsLabel: summarizeWorkCapsule(capsuleInputs),
      turnStart: row.turnStart === true,
      turnId,
      turnNumber: turn?.number ?? 0,
      turnEnd: turn !== undefined,
      turnRunning: row.turnRunning === true,
      turnDuration: turn?.durationMs === undefined ? "" : durationLabel(turn.durationMs),
      turnCost:
        turn === undefined || (turn.cost === 0 && turn.tokens === 0)
          ? ""
          : costFormatter.format(turn.cost),
      turnTokens:
        turn === undefined || turn.tokens === 0
          ? ""
          : `${tokensFormatter.format(turn.tokens)} tokens`,
      // Every reply stays readable when the turn folds, and so do a hand-over of the screen, which waits for the
      // person, and a new trigger's key, which they copy; only a row that is nothing but work goes with it.
      workOnly:
        !carriesWords(row) &&
        row.turn === undefined &&
        takeOver === undefined &&
        triggers.length === 0 &&
        connectCards.length === 0 &&
        embeds.length === 0,
      turnLabel: "",
      turnFolds: false,
      turnWorkShown: turnDrawn.has(turnId),
      turnFailed: !turnStopped && ((turn?.failed ?? false) || turnFailure !== undefined),
      turnStopped,
      turnFailure:
        turnStopped || turnFailure === undefined ? "" : failureHeadline(turnFailure.message),
      turnRetry: turnStopped || turnFailure === undefined ? "" : (turnAsked.get(turnId) ?? ""),
      turnFailureRaw:
        turnStopped || turnFailure === undefined
          ? ""
          : `${turnFailure.kind} failed: ${turnFailure.message}`,
      at: row.at,
      prevAt,
      url,
      timeIso: row.timeIso,
      diagnostics: row.diagnostics.map((d, dIdx) => ({ key: `${dIdx}`, ...d })),
      gapBefore,
      forkable,
      takeOver: takeOver !== undefined,
      takeOverReason: takeOver ?? "",
      triggers,
      connectCards,
      embeds,
    });
  }
  // A turn's label is its whole work, and a turn's last readable row can come before its tools: the label settles
  // once every row has been read.
  const folded = new Set(
    messages.filter((message) => message.workOnly).map((message) => message.turnId),
  );
  for (const message of messages) {
    // A step names where it ran when any of its turn's work ran on a laptop (ADR 0003).
    const inputs = rowWork.get(message.id) ?? [];
    const work = turnWork.get(message.turnId) ?? inputs;
    message.tools.forEach((tool, index) => {
      const input = inputs[index];
      if (input !== undefined) tool.where = stepPlace(input, work);
    });
  }
  for (const message of messages) {
    if (!message.turnEnd) continue;
    const inputs = turnWork.get(message.turnId);
    message.turnLabel = inputs === undefined ? "" : summarizeWorkCapsule(inputs);
    message.turnFolds =
      folded.has(message.turnId) ||
      message.turnFailureRaw !== "" ||
      message.turnCost !== "" ||
      message.turnTokens !== "";
  }
  // The turn the app is in now: its id tells the running clock which turn it is counting, and its step in flight
  // names what the turn is doing, in the capsule's own words.
  const running = rows.at(-1)?.turnRunning === true;
  return {
    messages,
    gapEnd: gaps[next]?.after ?? 0,
    runningTurn: running ? turnId : 0,
    runningVerb: running ? activePhraseOf(turnWork.get(turnId) ?? []) : "",
  };
};

/** The browser tool whose result hands the workspace's browser screen to the person (src/browser.ts). */
const TAKE_OVER_TOOL = "browser_take_over";
/** The trigger tool whose result's details hand the person a new trigger's key (src/triggers.ts). */
const CREATE_TRIGGER_TOOL = "create_trigger";
/** The tool whose result's details name a page the bot shows inside its message (src/pages.ts). */
const PUBLISH_PAGE_TOOL = "publish_page";

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const tokensFormatter = new Intl.NumberFormat();

/**
 * A reply's words as a quote takes them: its Markdown read as the chat draws it, without marks, and without its note
 * references ("[^source]"), which the chat draws as numbers a quote cannot follow.
 */
const quotablePlain = (markdown: string): string =>
  plainText(markdown.replace(/(?<!\])\[\^[^\]\s]+\](?!:)/gu, ""));

/** Projects the active transcript and its current turn from the session reducer's state. */
export const transcriptView = (
  active: ConversationSnapshot | undefined,
  viewer: string,
): Pick<
  Result<"follow">,
  | "entries"
  | "newest"
  | "earlier"
  | "gaps"
  | "gapEnd"
  | "queued"
  | "responding"
  | "runningTurn"
  | "runningVerb"
  | "liveText"
  | "liveBlocks"
  | "liveSteps"
  | "retrying"
  | "compacting"
  | "failure"
  | "typing"
> => {
  const { messages, gapEnd, runningTurn, runningVerb } = messagesOf(
    active,
    viewer,
    active?.failure,
  );
  const newestIsFailure = active?.entries.at(-1)?.role === "failure";
  return {
    entries: messages,
    newest: messages.at(-1)?.id ?? 0,
    earlier: active?.earlier ?? false,
    gaps: active?.gaps.length ?? 0,
    gapEnd,
    queued: queuedOf(active, viewer),
    responding: active?.live != null,
    runningTurn,
    runningVerb,
    liveText: active?.live?.text ?? "",
    liveBlocks: active?.live?.text ? replyBlocks(active.live.text, [active.live.text]) : [],
    liveSteps: Math.floor((active?.live?.text.length ?? 0) / 40),
    retrying: active?.live?.retry?.error ?? "",
    compacting: compactionLabel(active?.compactions ?? []),
    // A failure that stopped a turn is told by that turn's footer; the banner is left for one with no turn to own
    // it, so the same failure is never said twice.
    failure:
      newestIsFailure || active?.failure?.stopped === true
        ? ""
        : active?.failure !== undefined && !messages.some((m) => m.turnFailure !== "")
          ? `${active.failure.kind} failed: ${active.failure.message}`
          : "",
    typing: typingLabel(active?.typing ?? []),
  };
};
