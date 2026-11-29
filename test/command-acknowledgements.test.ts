import { describe, expect, expectTypeOf, it } from "vitest";
import { CommandAcknowledgements } from "../src/client/command-acknowledgements.ts";
import type { CommandResult, ResultCommand, SearchMatch } from "../src/protocol.ts";

describe("socket command acknowledgements", () => {
  it("gives each command one receipt path", () => {
    type Send = Parameters<CommandAcknowledgements["send"]>[0];
    type Request = Parameters<CommandAcknowledgements["request"]>;
    expectTypeOf<Extract<Send, Request[0]>>().toBeNever();
    expectTypeOf<Request["length"]>().toEqualTypeOf<1>();
  });

  it("reports a send immediately and preserves unrelated results for the rest of the app", () => {
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      sent.push(command);
      return true;
    });

    expect(commands.send({ type: "schedule.pause", scheduleId: "weekday" })).toEqual({
      ok: true,
      error: "",
    });
    expect(sent).toEqual([
      { type: "schedule.pause", scheduleId: "weekday", requestId: expect.any(String) },
    ]);
    expect(
      commands.receive({
        type: "command.result",
        command: "schedule.pause",
        requestId: sent[0].requestId,
        ok: false,
        error: { code: "missing", message: "Routine not found" },
      }),
    ).toBe(false);
  });

  it("settles only the command and request named by a Worker receipt", async () => {
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      sent.push(command);
      return true;
    });
    const tested = commands.confirm({ type: "schedule.test", scheduleId: "weekday" });
    const approved = commands.confirm({ type: "approval.decide", taskId: 8, decision: "allow" });

    const testResult = {
      type: "command.result",
      command: "schedule.test",
      requestId: sent[0].requestId,
      ok: false,
      error: { code: "missing", message: "Routine not found" },
    } as const;
    commands.receive({ ...testResult, command: "approval.decide" });
    commands.receive({ ...testResult, requestId: sent[1].requestId });
    commands.receive(testResult);
    commands.drop();

    await expect(tested).resolves.toEqual({ ok: false, error: "Routine not found" });
    await expect(approved).resolves.toEqual({ ok: false, error: "The session is not connected" });
  });

  it("delivers the approval rules snapshot and confirmation error to their own requests", async () => {
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      sent.push(command);
      return true;
    });
    const read = commands.request({ type: "approval.rules" });
    const edit = commands.request({
      type: "approval.rules",
      change: { action: "auto_review", on: false },
    });
    const confirmation = {
      type: "command.result",
      command: "approval.rules",
      requestId: sent[1].requestId,
      ok: false,
      error: { code: "confirm", message: "Confirm turning off Auto Review." },
    } satisfies CommandResult;
    const snapshot = {
      type: "command.result",
      command: "approval.rules",
      requestId: sent[0].requestId,
      ok: true,
      rules: { autoReview: true, rules: [] },
    } satisfies CommandResult;

    commands.receive(confirmation);
    commands.receive(snapshot);
    commands.drop();

    await expect(read).resolves.toEqual(snapshot);
    await expect(edit).resolves.toEqual(confirmation);
  });

  it("replaces only the older search and ignores its late Worker receipt", async () => {
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      sent.push(command);
      return true;
    });
    const older = commands.request({ type: "session.search", term: "before" });
    const routine = commands.confirm({ type: "schedule.test", scheduleId: "weekday" });
    const latest = commands.request({ type: "session.search", term: "after" });
    type SearchSuccess = Extract<Awaited<typeof latest>, { ok: true }>;
    expectTypeOf<SearchSuccess["command"]>().toEqualTypeOf<"session.search">();
    expectTypeOf<SearchSuccess["matches"]>().toEqualTypeOf<readonly SearchMatch[]>();
    const searchResult = {
      type: "command.result",
      command: "session.search",
      requestId: sent[2].requestId,
      matches: [],
      ok: true,
    } satisfies CommandResult;

    expect(commands.receive({ ...searchResult, requestId: sent[0].requestId })).toBe(true);
    expect(commands.receive(searchResult)).toBe(true);
    expect(
      commands.receive({
        type: "command.result",
        command: "schedule.test",
        requestId: sent[1].requestId,
        ok: true,
      }),
    ).toBe(true);

    await expect(older).resolves.toMatchObject({ ok: false, reason: "replaced" });
    await expect(latest).resolves.toEqual(searchResult);
    await expect(routine).resolves.toEqual({ ok: true, error: "" });
  });

  it("keeps chat creation and fork receipts separate on one socket", async () => {
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      sent.push(command);
      return true;
    });
    const create = commands.request({ type: "conversation.create", name: "New bot" });
    const fork = commands.request({
      type: "fork.submit",
      conversationId: 1,
      entryId: 3,
      direction: "Try again",
    });
    const refusal = {
      type: "command.result",
      command: "fork.submit",
      requestId: sent[1].requestId,
      ok: false,
      error: { code: "missing", message: "That message cannot be forked." },
    } satisfies CommandResult;
    expect(commands.receive({ ...refusal, requestId: sent[0].requestId })).toBe(true);
    expect(commands.receive(refusal)).toBe(true);
    commands.drop();
    await expect(fork).resolves.toEqual(refusal);
    await expect(create).resolves.toMatchObject({ ok: false, reason: "disconnected" });
  });

  it("can complete a fresh command after a rejected send or a lost connection", async () => {
    let connected = false;
    const sent: ResultCommand[] = [];
    const commands = new CommandAcknowledgements((command) => {
      if (!connected) return false;
      sent.push(command);
      return true;
    });
    const testCommand = { type: "schedule.test", scheduleId: "weekday" } as const;
    const disconnected = { ok: false, error: "The session is not connected" };
    await expect(commands.confirm(testCommand)).resolves.toEqual(disconnected);
    connected = true;
    const lost = commands.confirm(testCommand);
    commands.drop();
    const retry = commands.confirm(testCommand);

    commands.receive({
      type: "command.result",
      command: "schedule.test",
      requestId: sent[1].requestId,
      ok: true,
    });

    expect(sent[0].requestId).not.toEqual(sent[1].requestId);
    await expect(lost).resolves.toEqual(disconnected);
    await expect(retry).resolves.toEqual({ ok: true, error: "" });
  });
});
