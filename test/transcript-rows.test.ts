import type { TranscriptView } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { DENIED_CALL } from "../src/approval-protocol.ts";
import { conversationSnapshot, type TranscriptEntry } from "../src/client/session-state.ts";
import {
  carriesWords,
  correlateToolResults,
  formatMessageTime,
  roleLabel,
  splitParagraphs,
  toolStatus,
  transcriptRows,
} from "../src/client/transcript-rows.ts";

const NOW = Date.UTC(2026, 10, 13, 15, 30);
const options = { now: NOW, locale: "en-US", timeZone: "UTC" } as const;

const entry = (id: number, fields: Partial<TranscriptEntry> = {}): TranscriptEntry => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  role: "user",
  text: `text ${id}`,
  ...fields,
});
const request = (id: number, text: string, ...callIds: string[]): TranscriptEntry =>
  entry(id, {
    role: "assistant",
    text,
    toolCalls: callIds.map((callId) => ({ callId, name: `tool_${callId}`, args: { for: callId } })),
  });
const result = (
  id: number,
  callId: string,
  fields: Partial<TranscriptEntry> = {},
): TranscriptEntry =>
  entry(id, {
    role: "tool",
    text: `output of ${callId}`,
    toolResult: { callId, name: `tool_${callId}`, isError: false },
    ...fields,
  });

describe("role labels", () => {
  it("names every role the way the React transcript does", () => {
    expect(
      (
        [
          "user",
          "assistant",
          "system",
          "tool",
          "scheduled",
          "compaction",
          "reset",
          "event",
        ] as const
      ).map(roleLabel),
    ).toEqual([
      "User",
      "Assistant",
      "System",
      "Tool",
      "Scheduled",
      "Context summary",
      "Context reset",
      "Event",
    ]);
  });
});

describe("message time", () => {
  it("shows the time alone for today and the month and day with it for any other day", () => {
    expect(formatMessageTime(Date.UTC(2026, 10, 13, 9, 5), NOW, "en-US", "UTC")).toBe("9:05 AM");
    expect(formatMessageTime(Date.UTC(2026, 10, 12, 21, 45), NOW, "en-US", "UTC")).toBe(
      "Nov 12, 9:45 PM",
    );
    expect(formatMessageTime(Date.UTC(2025, 10, 13, 9, 5), NOW, "en-US", "UTC")).toBe(
      "Nov 13, 9:05 AM",
    );
  });

  it("tells today in the given time zone", () => {
    const lateUtc = Date.UTC(2026, 10, 13, 23, 30);
    expect(formatMessageTime(lateUtc, NOW, "en-US", "UTC")).toBe("11:30 PM");
    // 15:30 UTC is already the 14th in Auckland: the 13th at 23:30 UTC is the same day there, the 13th at 10:00 is not.
    expect(formatMessageTime(lateUtc, NOW, "en-US", "Pacific/Auckland")).toBe("12:30 PM");
    expect(formatMessageTime(Date.UTC(2026, 10, 13, 10, 0), NOW, "en-US", "Pacific/Auckland")).toBe(
      "Nov 13, 11:00 PM",
    );
  });

  it("gives a row its time as drawn and as an ISO instant, or none without a timestamp", () => {
    const [timed, untimed] = transcriptRows(
      [entry(2, { timestamp: Date.UTC(2026, 10, 13, 9, 5) }), entry(3)],
      [],
      false,
      options,
    );
    expect([timed?.time, timed?.timeIso]).toEqual(["9:05 AM", "2026-11-13T09:05:00.000Z"]);
    expect([untimed?.time, untimed?.timeIso]).toEqual(["", ""]);
  });
});

describe("paragraphs", () => {
  it("splits on blank lines and keeps single newlines", () => {
    expect(splitParagraphs("one\ntwo\n\nthree\n\n\n\nfour")).toEqual(["one\ntwo", "three", "four"]);
    expect(splitParagraphs("alone")).toEqual(["alone"]);
  });
});

describe("tool status", () => {
  const completed = { callId: "c", name: "n", isError: false };
  it("follows the committed result, then the live progress, then whether a run is active", () => {
    const progress = (status: "pending" | "running" | "done") => ({
      callId: "c",
      name: "n",
      status,
    });
    expect(toolStatus(completed, progress("running"), true)).toBe("completed");
    expect(toolStatus({ ...completed, isError: true }, undefined, false)).toBe("failed");
    expect(toolStatus(undefined, progress("running"), false)).toBe("running");
    expect(toolStatus(undefined, progress("done"), false)).toBe("completed");
    expect(toolStatus(undefined, progress("pending"), true)).toBe("waiting");
    expect(toolStatus(undefined, undefined, true)).toBe("waiting");
    expect(toolStatus(undefined, undefined, false)).toBe("missing");
  });
});

describe("correlating results with their requests", () => {
  it("pairs a result with the first request still waiting for its call ID, in order", () => {
    const entries = [
      request(2, "", "a"),
      result(3, "a"),
      request(4, "", "a", "b"),
      result(5, "b"),
      result(6, "a"),
    ];
    const { resultsByRequest, groupedResultIds } = correlateToolResults(entries);
    expect([...groupedResultIds]).toEqual([3, 5, 6]);
    expect(
      [...(resultsByRequest.get(2) ?? [])].map(([callId, found]) => [callId, found.id]),
    ).toEqual([["a", 3]]);
    expect(
      [...(resultsByRequest.get(4) ?? [])].map(([callId, found]) => [callId, found.id]),
    ).toEqual([
      ["b", 5],
      ["a", 6],
    ]);
  });

  it("leaves a result without a request alone", () => {
    const { groupedResultIds } = correlateToolResults([result(2, "x"), request(3, "", "x")]);
    expect(groupedResultIds.size).toBe(0);
  });
});

describe("transcript rows", () => {
  it("carries the images a message holds, and groups a run of tool calls with their own", () => {
    const chart = { type: "image/png", data: "iVBORw0KGgo=" };
    const rows = transcriptRows(
      [
        entry(2, { text: "What is this?", images: [chart] }),
        entry(3, { text: "", images: [chart] }),
        request(4, "", "a"),
      ],
      [],
      false,
      options,
    );
    expect(rows[0]).toMatchObject({ images: [chart], paragraphs: ["What is this?"] });
    // A message of images alone has no words, and is still not a tool request.
    expect(rows[1]).toMatchObject({ images: [chart], paragraphs: [""], detail: "" });
    expect(rows[2]).toMatchObject({ images: [], detail: "Tool request" });
  });

  it("shows a request's text, then its executions with the results folded in", () => {
    const rows = transcriptRows(
      [
        request(2, "Let me look.", "ok", "bad"),
        result(3, "ok", {
          timestamp: Date.UTC(2026, 10, 13, 9, 5),
          toolResult: {
            callId: "ok",
            name: "tool_ok",
            isError: false,
            details: { lines: 3 },
            nestedCalls: { calls: [], complete: true },
          },
        }),
        result(4, "bad", {
          text: "first\n\nsecond",
          toolResult: { callId: "bad", name: "tool_bad", isError: true },
          diagnostics: [{ severity: "warn", message: "Output truncated" }],
        }),
      ],
      [],
      false,
      options,
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect([row?.label, row?.detail, row?.paragraphs]).toEqual(["Assistant", "", ["Let me look."]]);
    const [ok, bad] = row?.executions ?? [];
    expect(ok).toMatchObject({
      name: "tool_ok",
      status: "completed",
      statusLabel: "Completed",
      time: "9:05 AM",
      hasArgs: true,
      args: '{\n  "for": "ok"\n}',
      paragraphs: ["output of ok"],
      details: '{\n  "lines": 3\n}',
      nested: '{\n  "calls": [],\n  "complete": true\n}',
      diagnostics: [],
    });
    expect(bad).toMatchObject({
      status: "failed",
      statusLabel: "Failed",
      paragraphs: ["first", "second"],
      details: "",
      nested: "",
      diagnostics: [{ severity: "Warn", message: "Output truncated" }],
    });
  });

  it("shows a call the person denied as Denied, without the note the model reads", () => {
    const rows = transcriptRows(
      [
        request(2, "", "gated"),
        result(3, "gated", {
          text: "",
          toolResult: { callId: "gated", name: "bash", isError: true },
          diagnostics: [
            { severity: "error", code: "blocked", message: `Tool call blocked: ${DENIED_CALL}` },
          ],
        }),
      ],
      [],
      false,
      options,
    );
    expect(rows[0]?.executions[0]).toMatchObject({
      status: "denied",
      statusLabel: "Denied",
      paragraphs: [],
      diagnostics: [],
    });
  });

  it("draws consecutive tool calls as one row: the first's id and time, every call in order", () => {
    const rows = transcriptRows(
      [
        { ...request(2, "Let me look.", "a"), timestamp: Date.UTC(2026, 10, 13, 9, 5) },
        result(3, "a"),
        { ...request(4, "Now the build.", "b"), timestamp: Date.UTC(2026, 10, 13, 9, 6) },
        result(5, "b"),
        { ...request(6, "", "c"), timestamp: Date.UTC(2026, 10, 13, 9, 7) },
      ],
      [],
      false,
      options,
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ id: 2, role: "assistant", label: "Assistant", detail: "" });
    expect([row?.time, row?.at]).toEqual(["9:05 AM", Date.UTC(2026, 10, 13, 9, 5)]);
    expect(row?.paragraphs).toEqual(["Let me look.", "Now the build."]);
    expect(row?.executions.map(({ callId, paragraphs }) => [callId, paragraphs])).toEqual([
      ["a", ["output of a"]],
      ["b", ["output of b"]],
      ["c", []],
    ]);
    expect(row?.executions.map(({ status }) => status)).toEqual([
      "completed",
      "completed",
      "missing",
    ]);
  });

  it("keeps a call of its own when the agent's words, a person or a lone result sit between them", () => {
    const rows = transcriptRows(
      [
        request(2, "", "a"),
        result(3, "a"),
        entry(4, { role: "assistant", text: "The log is clean." }),
        request(5, "", "b"),
        result(6, "b"),
        entry(7, { text: "And now?" }),
        request(8, "", "c"),
        result(9, "c"),
        result(10, "lone"),
        request(11, "", "d"),
      ],
      [],
      false,
      options,
    );
    expect(rows.map(({ id, executions }) => [id, executions.length])).toEqual([
      [2, 1],
      [4, 0],
      [5, 1],
      [7, 0],
      [8, 1],
      [10, 1],
      [11, 1],
    ]);
  });

  it("never groups across an entry the client has not loaded", () => {
    const rows = transcriptRows(
      [request(2, "", "a"), result(3, "a"), request(9, "", "b")],
      [],
      false,
      { ...options, gaps: [{ after: 3, upTo: 9 }] },
    );
    expect(rows.map(({ id }) => id)).toEqual([2, 9]);
  });

  it("shows a Tool request line under the Assistant title when the entry has no text", () => {
    const [row] = transcriptRows([request(2, "", "a")], [], false, options);
    expect([row?.label, row?.detail, row?.paragraphs]).toEqual(["Assistant", "Tool request", []]);
    expect(row?.executions.map(({ status }) => status)).toEqual(["missing"]);
  });

  it("reads live progress for a call without a result, and waits while a run is active", () => {
    const tools = [
      { callId: "run", name: "tool_run", status: "running" as const, output: "halfway" },
      {
        callId: "end",
        name: "tool_end",
        status: "done" as const,
        output: "all",
        details: { n: 1 },
      },
    ];
    const [row] = transcriptRows([request(2, "", "run", "end", "later")], tools, true, options);
    expect(row?.executions.map(({ status, paragraphs }) => [status, paragraphs])).toEqual([
      ["running", ["halfway"]],
      ["completed", ["all"]],
      ["waiting", []],
    ]);
    expect(row?.executions[1]?.details).toBe('{\n  "n": 1\n}');
  });

  it("shows a result with no request alone, without arguments or a title", () => {
    const [row] = transcriptRows([result(2, "lone")], [], true, options);
    expect(row).toMatchObject({ id: 2, label: "", paragraphs: [] });
    expect(row?.executions).toHaveLength(1);
    expect(row?.executions[0]).toMatchObject({
      name: "tool_lone",
      status: "completed",
      hasArgs: false,
      args: "",
      paragraphs: ["output of lone"],
    });
  });

  it("shows diagnostics under a message and splits its text into paragraphs", () => {
    const [row] = transcriptRows(
      [
        entry(2, {
          text: "one\n\ntwo",
          diagnostics: [{ severity: "info", code: "x", message: "Heads up" }],
        }),
      ],
      [],
      false,
      options,
    );
    expect(row).toMatchObject({
      label: "User",
      paragraphs: ["one", "two"],
      diagnostics: [{ severity: "Info", message: "Heads up" }],
    });
  });
});

describe("images a tool's result carries", () => {
  // A script's image() and a screenshot reach the model in the tool's result; the person sees them in the same step,
  // so a bot that says it showed a picture showed it to the person too.
  it("go with the step that ran the tool, and a lone result keeps its own", () => {
    const shot = { type: "image/png", data: "iVBORw0KGgo" };
    const rows = transcriptRows(
      [
        request(1, "Taking a look.", "a", "b"),
        result(2, "a", { images: [shot] }),
        result(3, "b"),
        result(4, "gone", { images: [shot, shot] }),
      ],
      [],
      false,
      options,
    );
    expect(rows[0]?.executions.map(({ images }) => images)).toEqual([[shot], []]);
    // The step holds the picture; the request's own message holds none.
    expect(rows[0]?.images).toEqual([]);
    expect(rows.at(-1)?.executions.map(({ images }) => images)).toEqual([[shot, shot]]);
  });
});

describe("every kind of entry the reducer makes", () => {
  const view = (entries: readonly object[]) =>
    ({
      conversation: { id: 1 },
      items: entries.map((value) => ({ kind: "entry", entry: value })),
      docs: {},
    }) as unknown as TranscriptView;
  const model = (message: object) => [{ timestamp: 1, ...message }];

  const entries = [
    { id: 2, conversationId: 1, kind: "pi.user", model: model({ role: "user", content: "Hello" }) },
    {
      id: 3,
      conversationId: 1,
      kind: "pi.assistant",
      model: model({ role: "assistant", content: [{ type: "text", text: "Hi" }] }),
    },
    {
      id: 4,
      conversationId: 1,
      kind: "pi.system",
      model: model({ role: "system", content: "Rules", sections: { notes: "Be brief" } }),
    },
    {
      id: 5,
      conversationId: 1,
      kind: "pi.user",
      model: model({ role: "user", content: "Scheduled instruction due now: Water the plants" }),
    },
    {
      id: 6,
      conversationId: 1,
      kind: "pi.compaction",
      model: model({ role: "user", content: "<summary>\nEarlier work.\n</summary>" }),
      data: { reason: "threshold" },
    },
    { id: 7, conversationId: 1, kind: "pi.reset" },
    { id: 8, conversationId: 1, kind: "app.custom", data: { a: 1 } },
    { id: 9, conversationId: 1, kind: "app.bare" },
    {
      id: 10,
      conversationId: 1,
      kind: "pi.assistant",
      model: model({
        role: "assistant",
        content: [],
        errorMessage: "The model failed",
      }),
    },
  ];

  it("labels and words each one as the React transcript does", () => {
    const snapshot = conversationSnapshot(1, view(entries));
    const rows = transcriptRows(snapshot.entries, [], false, options);
    expect(rows.map(({ id, label, text }) => [id, label, text])).toEqual([
      [2, "User", "Hello"],
      [3, "Assistant", "Hi"],
      [5, "Scheduled", "Water the plants"],
      [6, "Context summary", "Earlier work."],
      [7, "Context reset", "Context reset"],
      [8, "Event", '{"a":1}'],
      [9, "Event", "app.bare"],
      [10, "Assistant", "The model failed"],
    ]);
  });

  // pi-durable writes the model's system prompt, and each change to it, into the transcript for the model. The chat
  // shows people's words and the bots' answers (docs/app.md), so none of it is a row: not the prompt that opens a new
  // bot's conversation, and not the clock that moves on between two requests.
  it("leaves the model's system prompt and its updates out of the chat", () => {
    const snapshot = conversationSnapshot(1, view(entries));
    expect(snapshot.entries.find((each) => each.id === 4)?.role).toBe("context");
    const rows = transcriptRows(snapshot.entries, [], false, options);
    expect(rows.flatMap((row) => row.entryIds)).not.toContain(4);
    expect(rows.some((row) => row.text.includes("Be brief"))).toBe(false);
  });

  // A person's answer to an approval card stays in the transcript where the call was asked, and stays readable when
  // its turn folds, between the call and its result.
  it("keeps a person's answer to an approval as a row of its own, readable when the turn folds", () => {
    const at = Date.UTC(2026, 10, 13, 15, 2);
    const snapshot = conversationSnapshot(
      1,
      view([
        {
          id: 2,
          conversationId: 1,
          kind: "pi.user",
          model: model({ role: "user", content: "Go" }),
        },
        {
          id: 3,
          conversationId: 1,
          kind: "pi.assistant",
          model: model({
            role: "assistant",
            content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
          }),
        },
        {
          id: 4,
          conversationId: 1,
          kind: "app.approval-decided",
          data: { decision: "denied", title: "Comment on pull request #12", at },
        },
      ]),
    );
    const rows = transcriptRows(snapshot.entries, [], false, options);
    const decided = rows.find((row) => row.id === 4);
    expect(decided).toMatchObject({
      decided: { decision: "denied", title: "Comment on pull request #12" },
      paragraphs: [],
      at,
      time: "3:02 PM",
    });
    expect(carriesWords(decided!)).toBe(true);
  });
});

describe("the cost of a frame", () => {
  const entries = Array.from({ length: 2_000 }, (_, index) =>
    entry(index + 2, {
      role: index % 2 === 0 ? "user" : "assistant",
      timestamp: Date.UTC(2023, 10, 14, 22, 13) + index * 60_000,
    }),
  );

  // A formatter is made once per locale, zone and style: what a frame costs does not grow with its entries or frames.
  // Earlier tests may already have made them, so only the ceiling is asserted.
  it("reuses its date formatters over entries and frames", () => {
    let made = 0;
    class Counting extends Intl.DateTimeFormat {
      constructor(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        super(...args);
        made += 1;
      }
    }
    vi.stubGlobal("Intl", { ...Intl, DateTimeFormat: Counting });
    for (let frame = 0; frame < 50; frame += 1) transcriptRows(entries, [], false, options);
    expect(made).toBeLessThanOrEqual(4);
  });

  it("tells no time when the view tells them, and keeps each instant", () => {
    const rows = transcriptRows(entries, [], false, { now: NOW, formatTimes: false });
    expect(rows[0]).toMatchObject({ time: "", at: entries[0]!.timestamp });
  });
});

describe("turns", () => {
  const clock = (id: number): number => NOW - 600_000 + id * 60_000;

  it("opens on each person's input and tallies the turn on the row that ends it", () => {
    const rows = transcriptRows(
      [
        entry(2, { timestamp: clock(2) }),
        request(3, "let me look", "a"),
        result(4, "a", { timestamp: clock(4) }),
        entry(5, {
          role: "assistant",
          text: "Done.",
          timestamp: clock(5),
          usage: { tokens: 1_200, cost: 0.03 },
        }),
        entry(6, { timestamp: clock(6) }),
        entry(7, {
          role: "assistant",
          text: "Second.",
          timestamp: clock(7),
          usage: { tokens: 800, cost: 0.02 },
        }),
      ],
      [],
      false,
      options,
    );
    // The result is drawn under its request, so the first turn is three rows and the second is two.
    expect(rows.map((row) => row.turnStart === true)).toEqual([true, false, false, true, false]);
    expect(rows[0]?.turn).toBeUndefined();
    expect(rows[2]?.turn).toEqual({
      number: 1,
      durationMs: 3 * 60_000,
      tokens: 1_200,
      cost: 0.03,
      failed: false,
      running: false,
    });
    expect(rows[4]?.turn).toEqual({
      number: 2,
      durationMs: 60_000,
      tokens: 800,
      cost: 0.02,
      failed: false,
      running: false,
    });
  });

  it("does not time a turn across a gap before its correlated tool result", () => {
    const rows = transcriptRows(
      [
        entry(2, { timestamp: clock(2) }),
        { ...request(3, "Checking.", "a"), timestamp: clock(3) },
        result(6, "a", { timestamp: clock(6) }),
      ],
      [],
      false,
      { ...options, gaps: [{ after: 3, upTo: 6 }] },
    );
    expect(rows.at(-1)?.entryIds).toContain(6);
    expect(rows.at(-1)?.turn).toBeDefined();
    expect(rows.at(-1)?.turn?.durationMs).toBeUndefined();
  });

  it("claims no duration for a turn whose middle is unloaded, and still sums what it knows", () => {
    const rows = transcriptRows(
      [
        entry(2, { timestamp: clock(2) }),
        entry(3, { role: "assistant", text: "Partway.", timestamp: clock(3) }),
        entry(6, {
          role: "assistant",
          text: "After the gap.",
          timestamp: clock(6),
          usage: { tokens: 40, cost: 0.5 },
        }),
      ],
      [],
      false,
      { ...options, gaps: [{ after: 3, upTo: 6 }] },
    );
    expect(rows[2]?.turn).toEqual({
      number: 1,
      tokens: 40,
      cost: 0.5,
      failed: false,
      running: false,
    });
  });

  it("gives the live turn no end to time or fold while a run answers it", () => {
    const rows = transcriptRows(
      [
        entry(2, { timestamp: clock(2) }),
        entry(3, { role: "assistant", text: "Working.", timestamp: clock(3) }),
      ],
      [],
      true,
      options,
    );
    expect(rows[1]?.turn).toEqual({
      number: 1,
      tokens: 0,
      cost: 0,
      failed: false,
      running: true,
    });
  });

  it("marks a turn that holds a failure, so the footer can say so", () => {
    const rows = transcriptRows(
      [
        entry(2, { timestamp: clock(2) }),
        entry(3, { role: "failure", text: "Work stopped.", timestamp: clock(3) }),
      ],
      [],
      false,
      options,
    );
    expect(rows[1]?.turn).toMatchObject({ number: 1, failed: true, running: false });
  });

  it("opens a turn for the rows a page of history begins inside", () => {
    const rows = transcriptRows(
      [
        request(3, "still working", "a"),
        result(4, "a", { timestamp: clock(4) }),
        entry(5, { timestamp: clock(5) }),
      ],
      [],
      false,
      options,
    );
    // The call and its result are one row; the person's input opens the turn after it.
    expect(rows.map((row) => row.turnStart === true)).toEqual([true, true]);
    expect(rows[0]?.turn).toMatchObject({ number: 1 });
    expect(rows[1]?.turn).toMatchObject({ number: 2 });
  });
});
