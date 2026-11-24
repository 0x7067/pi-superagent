// What a transcript draws of its entries, as plain rows: the labels, the tool executions with their results, the
// times, the paragraphs. Portable (no React, no Node), so the Exact app shares it; src/client/Transcript.tsx is the
// behavior it follows. A row carries no markup: the view decides how to lay it out.
import { DENIED_CALL } from "../protocol.ts";
import type {
  ToolProgress,
  TranscriptEntry,
  TranscriptImage,
  TranscriptToolCall,
  TranscriptToolResult,
} from "./session-state.ts";

export type ToolDisplayStatus =
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "denied"
  | "missing";

export const TOOL_STATUS_LABEL: Readonly<Record<ToolDisplayStatus, string>> = {
  waiting: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  denied: "Denied",
  missing: "No result",
};

const ROLE_LABEL: Readonly<Record<TranscriptEntry["role"], string>> = {
  user: "User",
  assistant: "Assistant",
  system: "System",
  tool: "Tool",
  scheduled: "Scheduled",
  compaction: "Context summary",
  reset: "Context reset",
  failure: "Work stopped",
  event: "Event",
  context: "Context",
};

export const roleLabel = (role: TranscriptEntry["role"]): string => ROLE_LABEL[role];

/** A diagnostic as drawn: its severity capitalized, then its message ("Warn: Output truncated"). */
export interface DiagnosticRow {
  readonly severity: string;
  readonly message: string;
}

export interface ExecutionRow {
  readonly callId: string;
  readonly name: string;
  readonly status: ToolDisplayStatus;
  readonly statusLabel: string;
  /** The result's time as drawn, or "" while there is no result. */
  readonly time: string;
  readonly timeIso: string;
  /** The result's instant in epoch milliseconds, 0 while there is no result. */
  readonly at: number;
  /** False for a result shown without its request: there are no arguments to show. */
  readonly hasArgs: boolean;
  /** The arguments as pretty JSON, "" when there are none to show. */
  readonly args: string;
  readonly paragraphs: readonly string[];
  /** The details as pretty JSON, "" when there are none. */
  readonly details: string;
  /** The nested tool calls as pretty JSON, "" when there are none. */
  readonly nested: string;
  readonly diagnostics: readonly DiagnosticRow[];
  /**
   * The images the result carries: a screenshot, or what a script showed with `image()`. The model sees them in the
   * result, so the person sees them in the step.
   */
  readonly images: readonly TranscriptImage[];
}

export interface TranscriptRow {
  /** The entry this row stands for, which a gap's position is told by. */
  readonly id: number;
  /** Every raw entry ID represented in this row (including joined consecutive tool turns and correlated results). */
  readonly entryIds: readonly number[];
  readonly role: TranscriptEntry["role"];
  /** The title; "" for a tool result without its request, which has no message of its own. */
  readonly label: string;
  /** "Tool request" for an assistant entry that only calls tools, else "". */
  readonly detail: string;
  readonly time: string;
  readonly timeIso: string;
  /** The entry's instant in epoch milliseconds, 0 for an entry made without a message. */
  readonly at: number;
  readonly text: string;
  /** What the assistant entry reported about itself, summed over the entries a merged row stands for. */
  readonly usage?: Readonly<{ tokens: number; cost: number }>;
  /** Milliseconds the merged row of entries spanned, when every assistant entry measured itself. */
  readonly durationMs?: number;
  /** The text split on blank lines; empty for a tool request or a lone result. */
  readonly paragraphs: readonly string[];
  /** The images the message carries, drawn after its words; empty for an entry without any. */
  readonly images: readonly TranscriptImage[];
  /** The voice note a person's message was, drawn as its label: "Voice note · 0:42". */
  readonly voice?: { readonly seconds: number };
  /** The embedded page the message came from, drawn as its label: "From the page · Launch tracker". */
  readonly page?: { readonly title: string };
  readonly diagnostics: readonly DiagnosticRow[];
  readonly executions: readonly ExecutionRow[];
  /** Who said it, when a bot spoke in a group chat: the row shows its picture and name above its words. */
  readonly speaker?: { readonly name: string; readonly picture: string };
  /** A person's answer to an approval card: the quiet line Allowed or Denied, with what was decided. */
  readonly decided?: TranscriptEntry["decided"];
  /** True for the row that opens the turn: a person's input, or the first row when the history begins inside one. */
  readonly turnStart?: boolean;
  /** The turn's tally, drawn as its footer, on the row that ends it. */
  readonly turn?: TurnSummary;
  /** True on every row of a turn a live run is still answering: such a turn stays open as it arrives. */
  readonly turnRunning?: boolean;
}

/**
 * What a turn adds up to. A turn is a person's input together with every entry that follows it, up to the next
 * person's input: the unit a reader thinks in, and the unit the transcript folds.
 */
export interface TurnSummary {
  /** The turn's place in the transcript as loaded, counted from one. */
  readonly number: number;
  /** Milliseconds from the turn's first entry to its last, when both ends are loaded and no gap lies between them. */
  readonly durationMs?: number;
  /** The tokens the turn's assistant entries reported, summed. */
  readonly tokens: number;
  /** The cost the turn's assistant entries reported, summed. */
  readonly cost: number;
  /** True when the turn holds a failure: the run stopped without answering it. */
  readonly failed: boolean;
  /** True while a live run still answers the turn: it has no end yet, so it shows no time and does not fold. */
  readonly running: boolean;
}

/** Text as paragraphs: a blank line (two newlines or more) starts a new one. */
export const splitParagraphs = (text: string): string[] => text.split(/\n{2,}/);

const capitalize = (value: string): string =>
  value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);

export const diagnosticRows = (
  diagnostics: readonly { readonly severity: string; readonly message: string }[] | undefined,
): DiagnosticRow[] =>
  (diagnostics ?? []).map(({ severity, message }) => ({
    severity: capitalize(severity),
    message,
  }));

// One formatter per locale, zone and style: making one costs far more than using it, and a frame formats every entry.
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = JSON.stringify([locale, options]);
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, formatter);
  }
  return formatter;
};

/**
 * An entry's time as drawn: the time alone for today, else the month and day with it. `now` is the caller's clock
 * (milliseconds); `locale` and `timeZone` are the viewer's unless given.
 */
export function formatMessageTime(
  timestamp: number,
  now: number,
  locale?: string,
  timeZone?: string,
): string {
  const day = formatterFor(locale, { timeZone, year: "numeric", month: "numeric", day: "numeric" });
  const isToday = day.format(timestamp) === day.format(now);
  return formatterFor(locale, {
    timeZone,
    ...(isToday ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(timestamp);
}

/**
 * Which request each result answers, by call ID: the first request still waiting for that call. The results so
 * grouped are shown under their request, not again where they sit in the transcript.
 */
export function correlateToolResults(entries: readonly TranscriptEntry[]): {
  readonly resultsByRequest: ReadonlyMap<number, ReadonlyMap<string, TranscriptEntry>>;
  readonly groupedResultIds: ReadonlySet<number>;
} {
  const pending = new Map<string, number[]>();
  const resultsByRequest = new Map<number, Map<string, TranscriptEntry>>();
  const groupedResultIds = new Set<number>();

  for (const entry of entries) {
    for (const call of entry.toolCalls ?? []) {
      const requests = pending.get(call.callId) ?? [];
      requests.push(entry.id);
      pending.set(call.callId, requests);
    }
    if (entry.toolResult === undefined) continue;

    const requests = pending.get(entry.toolResult.callId);
    const requestId = requests?.shift();
    if (requestId === undefined) continue;
    const results = resultsByRequest.get(requestId) ?? new Map<string, TranscriptEntry>();
    results.set(entry.toolResult.callId, entry);
    resultsByRequest.set(requestId, results);
    groupedResultIds.add(entry.id);
    if (requests?.length === 0) pending.delete(entry.toolResult.callId);
  }

  return { resultsByRequest, groupedResultIds };
}

/** A call's status: its committed result first, then the live progress, else whether a run could still answer it. */
export function toolStatus(
  committed: TranscriptToolResult | undefined,
  progress: ToolProgress | undefined,
  runActive: boolean,
): ToolDisplayStatus {
  if (committed !== undefined) return committed.isError ? "failed" : "completed";
  if (progress?.status === "running") return "running";
  if (progress?.status === "done") return "completed";
  return runActive ? "waiting" : "missing";
}

const pretty = (value: unknown): string => JSON.stringify(value, null, 2) ?? "";

const timeOf = (
  timestamp: number | undefined,
  now: number,
  locale: string | undefined,
  timeZone: string | undefined,
  format: boolean,
): { time: string; timeIso: string; at: number } =>
  timestamp === undefined
    ? { time: "", timeIso: "", at: 0 }
    : {
        time: format ? formatMessageTime(timestamp, now, locale, timeZone) : "",
        timeIso: new Date(timestamp).toISOString(),
        at: timestamp,
      };

/** How the rows are drawn: the clock, and the viewer's locale and time zone unless given. */
export interface RowOptions {
  readonly now: number;
  readonly locale?: string;
  readonly timeZone?: string;
  /** False when the view tells the times itself from `at` (the Exact app does, on the platform): `time` is then "". */
  readonly formatTimes?: boolean;
  /** The entries the client has not loaded: a group of tool calls never spans one, so its button keeps its place. */
  readonly gaps?: readonly { readonly after: number; readonly upTo: number }[];
}

function executionRow(
  call: TranscriptToolCall,
  progress: ToolProgress | undefined,
  result: TranscriptEntry | undefined,
  runActive: boolean,
  showArguments: boolean,
  options: RowOptions,
): ExecutionRow {
  const committed = result?.toolResult;
  const denied = committed?.isError === true && result !== undefined && deniedResult(result);
  const status = denied ? "denied" : toolStatus(committed, progress, runActive);
  // A denied call's result is the note the model reads ("Do not try it again…"), not something for the person.
  const output = denied ? undefined : (result?.text ?? progress?.output);
  const details = committed?.details ?? progress?.details;
  return {
    callId: call.callId,
    name: call.name,
    status,
    statusLabel: TOOL_STATUS_LABEL[status],
    ...timeOf(
      result?.timestamp,
      options.now,
      options.locale,
      options.timeZone,
      options.formatTimes !== false,
    ),
    hasArgs: showArguments,
    args: showArguments ? pretty(call.args) : "",
    paragraphs: output === undefined || output.length === 0 ? [] : splitParagraphs(output),
    details: details === undefined ? "" : pretty(details),
    nested: committed?.nestedCalls === undefined ? "" : pretty(committed.nestedCalls),
    diagnostics: denied ? [] : diagnosticRows(result?.diagnostics ?? progress?.diagnostics),
    images: result?.images ?? [],
  };
}

/**
 * A call the person denied at the approvals gate: its result is the gate's block, "Tool call blocked: " and the note
 * the Worker writes for a denial (src/approvals.ts), as a diagnostic, or as its text where it is written as one.
 */
const deniedResult = (result: TranscriptEntry): boolean =>
  result.text.trim().endsWith(DENIED_CALL) ||
  (result.diagnostics ?? []).some(({ message }) => message.trim().endsWith(DENIED_CALL));

/**
 * The rows a transcript draws, in order. An assistant entry with tool calls shows its text, or a "Tool request"
 * line when it has none, then one execution per call; the results it is answered by are folded into those and not
 * rows of their own. A result with no request in the entries is a row of its own, without arguments. Consecutive
 * entries that call tools are drawn as one row, one group of calls (see `groupedToolRows`).
 */
export function transcriptRows(
  entries: readonly TranscriptEntry[],
  tools: readonly ToolProgress[],
  runActive: boolean,
  options: RowOptions,
): TranscriptRow[] {
  const { resultsByRequest, groupedResultIds } = correlateToolResults(entries);
  const progress = new Map(tools.map((tool) => [tool.callId, tool]));
  const rows: TranscriptRow[] = [];
  // The rows that call tools, by entry id: only they join into a group.
  const requests = new Set<number>();

  for (const entry of entries) {
    if (groupedResultIds.has(entry.id)) continue;
    // The model's system prompt and its updates are the model's context, not the chat: a person reads none of it.
    if (entry.role === "context") continue;
    const time = timeOf(
      entry.timestamp,
      options.now,
      options.locale,
      options.timeZone,
      options.formatTimes !== false,
    );
    const base = {
      id: entry.id,
      role: entry.role,
      ...time,
    };

    if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
      const results = resultsByRequest.get(entry.id);
      const resultIds = results === undefined ? [] : [...results.values()].map((r) => r.id);
      const request = entry.text.length === 0;
      requests.add(entry.id);
      rows.push({
        ...base,
        entryIds: [entry.id, ...resultIds],
        label: roleLabel(entry.role),
        detail: request ? "Tool request" : "",
        text: entry.text,
        paragraphs: request ? [] : splitParagraphs(entry.text),
        images: entry.images ?? [],
        ...(entry.usage === undefined ? {} : { usage: entry.usage }),
        ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
        diagnostics: request ? [] : diagnosticRows(entry.diagnostics),
        executions: entry.toolCalls.map((call) =>
          executionRow(
            call,
            progress.get(call.callId),
            results?.get(call.callId),
            runActive,
            true,
            options,
          ),
        ),
      });
      continue;
    }

    if (entry.toolResult !== undefined) {
      rows.push({
        ...base,
        entryIds: [entry.id],
        label: "",
        detail: "",
        // The result's own time is its execution's, not a message title's.
        timeIso: "",
        time: "",
        at: 0,
        text: "",
        paragraphs: [],
        images: [],
        diagnostics: [],
        executions: [
          executionRow(
            { callId: entry.toolResult.callId, name: entry.toolResult.name, args: {} },
            undefined,
            entry,
            false,
            false,
            options,
          ),
        ],
      });
      continue;
    }

    rows.push({
      ...base,
      entryIds: [entry.id],
      label:
        entry.speaker === undefined
          ? roleLabel(entry.role)
          : `${entry.speaker.picture} ${entry.speaker.name}`,
      ...(entry.speaker === undefined ? {} : { speaker: entry.speaker }),
      ...(entry.decided === undefined ? {} : { decided: entry.decided }),
      detail: "",
      text: entry.text,
      ...(entry.usage === undefined ? {} : { usage: entry.usage }),
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      paragraphs: entry.decided === undefined ? splitParagraphs(entry.text) : [],
      images: entry.images ?? [],
      ...(entry.voice === undefined ? {} : { voice: { seconds: entry.voice.seconds } }),
      ...(entry.page === undefined ? {} : { page: { title: entry.page.title } }),
      diagnostics: diagnosticRows(entry.diagnostics),
      executions: [],
    });
  }
  const grouped = groupedToolRows(rows, requests, options.gaps ?? []);
  const timestamps = new Map<number, number>();
  for (const entry of entries) {
    if (entry.timestamp !== undefined) timestamps.set(entry.id, entry.timestamp);
  }
  return withTurns(grouped, timestamps, options.gaps ?? [], runActive);
}

/** True when an entry the client has not loaded lies between the two ids, so a group must not span them. */
const gapBetween = (
  before: number,
  after: number,
  gaps: readonly { readonly after: number; readonly upTo: number }[],
): boolean => gaps.some((gap) => gap.after >= before && gap.upTo <= after);

export const isRelay = ({ name, status }: ExecutionRow): boolean =>
  (name === "work_item_message" || name === "subagent_message") && status !== "failed";

/**
 * True for a row a reader keeps when its turn folds: the person's own input, a note the product writes (a failure,
 * a person's answer to an approval), or an answer with words or images in it. A row that is nothing but work folds with the work.
 */
export const carriesWords = (row: TranscriptRow): boolean =>
  row.role === "user" ||
  row.role === "scheduled" ||
  row.role === "failure" ||
  row.decided !== undefined ||
  row.text !== "" ||
  row.images.length > 0 ||
  row.executions.some(isRelay);

const opensTurn = (row: TranscriptRow | undefined): boolean =>
  row?.role === "user" || row?.role === "scheduled";

/**
 * The rows with their turns marked: the row that opens each turn, and the tally on the row that ends it. Every
 * person's input opens a turn; rows before the first input belong to the turn a page of history begins inside.
 * A turn's time is wall clock from its first entry to its last, kept only when both ends are loaded and no gap
 * falls between them, so a half-loaded turn never claims a duration it cannot know.
 */
function withTurns(
  rows: readonly TranscriptRow[],
  timestamps: ReadonlyMap<number, number>,
  gaps: readonly { readonly after: number; readonly upTo: number }[],
  runActive: boolean,
): TranscriptRow[] {
  const marked = rows.map((row) => ({ ...row }));
  let number = 0;
  let from = 0;
  for (let index = 1; index <= marked.length; index += 1) {
    if (index < marked.length && !opensTurn(marked[index])) continue;
    const first = marked[from];
    const last = marked[index - 1];
    if (first === undefined || last === undefined) break;
    number += 1;
    first.turnStart = true;
    // The tally sits on the last row that stays readable when the turn folds: a row that is nothing but work
    // would take its footer into the fold with it.
    const members = marked.slice(from, index);
    const answer = members.slice(1);
    const soleCapsule = answer.length === 1 && answer[0]?.executions.length ? answer[0] : undefined;
    // A lone capsule is the answer to a person. Keep its one-tap inspection rather than wrapping it in a second
    // disclosure. Scheduled checks have their own quiet completion line in place of an answer.
    const ends =
      (first.role === "user" ? soleCapsule : undefined) ?? members.findLast(carriesWords) ?? last;
    // A live run answers the last turn until it stops: that turn has no end to time or fold, and every one of
    // its rows stays open as it arrives.
    const running = runActive && index === marked.length;
    if (running) {
      for (let each = from; each < index; each += 1) {
        const row = marked[each];
        if (row !== undefined) row.turnRunning = true;
      }
    }
    let startedAt: number | undefined;
    let endedAt: number | undefined;
    let endId = last.id;
    let tokens = 0;
    let cost = 0;
    let failed = false;
    for (let each = from; each < index; each += 1) {
      const row = marked[each];
      if (row === undefined) continue;
      if (row.role === "failure") failed = true;
      tokens += row.usage?.tokens ?? 0;
      cost += row.usage?.cost ?? 0;
      for (const id of row.entryIds) {
        endId = Math.max(endId, id);
        const at = timestamps.get(id);
        if (at === undefined) continue;
        startedAt = startedAt === undefined ? at : Math.min(startedAt, at);
        endedAt = endedAt === undefined ? at : Math.max(endedAt, at);
      }
    }
    const durationMs =
      startedAt === undefined ||
      endedAt === undefined ||
      running ||
      !opensTurn(first) ||
      gapBetween(first.id, endId, gaps)
        ? undefined
        : Math.max(0, endedAt - startedAt);
    if (ends !== undefined)
      ends.turn = {
        number,
        ...(durationMs === undefined ? {} : { durationMs }),
        tokens,
        cost,
        failed,
        running,
      };
    from = index;
  }
  return marked;
}

/** Two rows as one group: the first one's id, title and fork, with every call and every word of both. */
const joined = (group: TranscriptRow, row: TranscriptRow): TranscriptRow => {
  const text =
    group.text === "" ? row.text : row.text === "" ? group.text : `${group.text}\n\n${row.text}`;
  const usage =
    group.usage === undefined
      ? row.usage
      : row.usage === undefined
        ? group.usage
        : {
            tokens: group.usage.tokens + row.usage.tokens,
            cost: group.usage.cost + row.usage.cost,
          };
  return {
    ...group,
    entryIds: [...group.entryIds, ...row.entryIds],
    // The group's time is its first call's, unless that one has none and a later call has one.
    ...(group.at === 0 ? { time: row.time, timeIso: row.timeIso, at: row.at } : {}),
    detail: text === "" ? "Tool request" : "",
    text,
    ...(usage === undefined ? {} : { usage }),
    // The group spans its entries: it lasts as long as the last of them that measured itself.
    ...(row.durationMs === undefined
      ? {}
      : { durationMs: (group.durationMs ?? 0) + row.durationMs }),
    paragraphs: [...group.paragraphs, ...row.paragraphs],
    images: [...group.images, ...row.images],
    diagnostics: [...group.diagnostics, ...row.diagnostics],
    executions: [...group.executions, ...row.executions],
  };
};

/**
 * The rows with each run of consecutive tool calls drawn as one: a request whose next row is a request joins it, and
 * only an assistant's own words or an entry of its own between them (a message, a result, an unloaded gap) keeps them
 * apart. The group keeps the first row's id and time, so it is drawn where the first call is and told its time, and
 * the words of the entries that follow it become its further paragraphs. Nothing about the entries changes: this is
 * how a view lays them out.
 */
function groupedToolRows(
  rows: readonly TranscriptRow[],
  requests: ReadonlySet<number>,
  gaps: readonly { readonly after: number; readonly upTo: number }[],
): TranscriptRow[] {
  const grouped: TranscriptRow[] = [];
  for (const row of rows) {
    const last = grouped.at(-1);
    if (
      last !== undefined &&
      requests.has(last.id) &&
      requests.has(row.id) &&
      !gapBetween(last.id, row.id, gaps)
    ) {
      grouped[grouped.length - 1] = joined(last, row);
      continue;
    }
    grouped.push(row);
  }
  return grouped;
}
