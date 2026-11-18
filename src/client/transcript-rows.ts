// What a transcript draws of its entries, as plain rows: the labels, the tool executions with their results, the
// times, the paragraphs. Portable (no React, no Node), so the Exact app shares it; src/client/Transcript.tsx is the
// behavior it follows. A row carries no markup: the view decides how to lay it out.
import type {
  ToolProgress,
  TranscriptEntry,
  TranscriptImage,
  TranscriptToolCall,
  TranscriptToolResult,
} from "./session-state.ts";

export type ToolDisplayStatus = "waiting" | "running" | "completed" | "failed" | "missing";

export const TOOL_STATUS_LABEL: Readonly<Record<ToolDisplayStatus, string>> = {
  waiting: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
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
  /** The text split on blank lines; empty for a tool request or a lone result. */
  readonly paragraphs: readonly string[];
  /** The images the message carries, drawn after its words; empty for an entry without any. */
  readonly images: readonly TranscriptImage[];
  readonly diagnostics: readonly DiagnosticRow[];
  readonly executions: readonly ExecutionRow[];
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
  const status = toolStatus(committed, progress, runActive);
  const output = result?.text ?? progress?.output;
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
    diagnostics: diagnosticRows(result?.diagnostics ?? progress?.diagnostics),
  };
}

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
      label: roleLabel(entry.role),
      detail: "",
      text: entry.text,
      paragraphs: splitParagraphs(entry.text),
      images: entry.images ?? [],
      diagnostics: diagnosticRows(entry.diagnostics),
      executions: [],
    });
  }
  return groupedToolRows(rows, requests, options.gaps ?? []);
}

/** True when an entry the client has not loaded lies between the two ids, so a group must not span them. */
const gapBetween = (
  before: number,
  after: number,
  gaps: readonly { readonly after: number; readonly upTo: number }[],
): boolean => gaps.some((gap) => gap.after >= before && gap.upTo <= after);

/** Two rows as one group: the first one's id, title and fork, with every call and every word of both. */
const joined = (group: TranscriptRow, row: TranscriptRow): TranscriptRow => {
  const text =
    group.text === "" ? row.text : row.text === "" ? group.text : `${group.text}\n\n${row.text}`;
  return {
    ...group,
    entryIds: [...group.entryIds, ...row.entryIds],
    // The group's time is its first call's, unless that one has none and a later call has one.
    ...(group.at === 0 ? { time: row.time, timeIso: row.timeIso, at: row.at } : {}),
    detail: text === "" ? "Tool request" : "",
    text,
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
