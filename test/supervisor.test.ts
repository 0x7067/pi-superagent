import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type TaskInspection,
} from "@earendil-works/pi-durable";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { DeliverScheduledInstruction, type ScheduledInstruction } from "../src/schedule.ts";
import {
  SUPERVISOR_INTERVAL_MS,
  Supervision,
  createSupervisorExtension,
  stoppedChainReport,
  stoppedWatchingReport,
} from "../src/supervisor.ts";
import { Subagents } from "../src/subagents.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { TASK_KIND } from "../src/protocol.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

/** The supervisor tasks the session keeps live, as the next look's arm. */
async function supervisorTasks(harness: Harness): Promise<TaskInspection[]> {
  return (await harness.inspect(context)).tasks.filter(
    (task) => task.record.kind === TASK_KIND.supervisor,
  );
}

/** The one supervisor task the session keeps, once it is asleep and armed. */
async function supervisorTask(harness: Harness): Promise<TaskInspection> {
  await drain(harness);
  const [armed] = await supervisorTasks(harness);
  if (armed?.state.kind !== "sleeping") throw new Error("the session's supervisor is not armed");
  return armed;
}

/** One session as this suite drives it: a Harness, the session's agent, and the conversations a look writes to. */
async function open(clock: () => number = () => NOW) {
  let harness: Harness | undefined;
  let turns = 0;
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 400 }, () => () => {
      turns++;
      return fauxAssistantMessage([fauxText("Noted.")]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "supervisor-test",
    sandboxes: sandboxes.provider,
    harness: () => harness,
  });
  const session = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: clock },
    context,
  );
  harness = session;
  await session.root(context);
  return {
    session,
    agent,
    turns: () => turns,
    async supervise(now = NOW) {
      return agent.supervisor.supervise(session, now, context);
    },
    sandboxes,
    /** A second look by a freshly built supervisor, as a restarted instance makes it: the storage is the same. */
    async superviseAgain(now = NOW) {
      const restarted = createSupervisorExtension({ harness: () => session });
      return restarted.supervise(session, now, context);
    },
    sent: (conversationId: ConversationId, requestId: string) =>
      session.commit((tx) => tx.submissionByRequest(conversationId, requestId), context),
    supervision: () => session.snapshot(Supervision, context),
    async close() {
      await session.close(context);
    },
  };
}

/** The text of a message as a person reads it, whatever shape its content has. */
const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** What the main conversation holds as the text of its user lines, oldest first: what a person was told. */
async function heard(session: Awaited<ReturnType<typeof open>>): Promise<string[]> {
  const page = await session.session.commit(
    (tx) => tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 200),
    context,
  );
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map((message) => textOf(message));
}

describe("the session's supervisor", () => {
  it("cancels the later of two scheduled instructions that would do the same thing", async () => {
    const session = await open();
    try {
      const instruction = (id: string, runAt: number): ScheduledInstruction => ({
        id,
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Summarize the open pull requests for me",
        runAt,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      await session.session.commit(async (tx) => {
        for (const each of [
          instruction("schedule:early", NOW + MINUTE),
          instruction("schedule:late", NOW + 2 * MINUTE),
        ])
          await tx.createTask(DeliverScheduledInstruction, each, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          });
      }, context);
      const first = await session.supervise();
      expect(first.acted).toEqual(["cancelled schedule:late, which does what schedule:early does"]);
      const live = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => ({
          id: (record.input as ScheduledInstruction).id,
          cancelled: record.abortRequested === true,
        }));
      }, context);
      expect(live).toEqual(
        expect.arrayContaining([
          { id: "schedule:early", cancelled: false },
          { id: "schedule:late", cancelled: true },
        ]),
      );

      // The duplicate is gone, so no later look cancels anything.
      expect((await session.superviseAgain(NOW + MINUTE)).acted).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("keeps two routines on the same days at different local times, and cancels one at the same time", async () => {
    const session = await open();
    try {
      // NOW is Friday 15 January 2027, 08:00 UTC: three weekday checks of the queue, two at 08:00 and one at 18:00.
      const instruction = (id: string, runAt: number, time: string): ScheduledInstruction => ({
        id,
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Check the deploy queue",
        runAt,
        recurrence: {
          cadence: { unit: "day", interval: 1 },
          timezone: "UTC",
          days: ["mon", "tue", "wed", "thu", "fri"],
          time,
        },
      });
      await session.session.commit(async (tx) => {
        for (const each of [
          instruction("schedule:morning", NOW + MINUTE, "08:01"),
          instruction("schedule:evening", NOW + 10 * 60 * MINUTE + MINUTE, "18:01"),
          instruction("schedule:morning-again", NOW + MINUTE + 3 * 24 * 60 * MINUTE, "08:01"),
        ])
          await tx.createTask(DeliverScheduledInstruction, each, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          });
      }, context);
      expect((await session.supervise()).acted).toEqual([
        "cancelled schedule:morning-again, which does what schedule:morning does",
      ]);
      const live = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => ({
          id: (record.input as ScheduledInstruction).id,
          cancelled: record.abortRequested === true,
        }));
      }, context);
      expect(live).toEqual(
        expect.arrayContaining([
          { id: "schedule:morning", cancelled: false },
          { id: "schedule:evening", cancelled: false },
          { id: "schedule:morning-again", cancelled: true },
        ]),
      );
    } finally {
      await session.close();
    }
  });

  it("keeps two daily routines given equivalent zone names at different hours, as before chosen days", async () => {
    const session = await open();
    try {
      // Two daily "Stretch" reminders, one asked for in America/New_York and one in US/Eastern, an hour apart.
      await session.session.commit(async (tx) => {
        for (const [id, runAt, timezone] of [
          ["schedule:morning", NOW + MINUTE, "America/New_York"],
          ["schedule:evening", NOW + 60 * MINUTE, "US/Eastern"],
        ] as const)
          await tx.createTask(
            DeliverScheduledInstruction,
            {
              id,
              conversationId: ROOT_CONVERSATION_ID,
              instruction: "Stretch",
              runAt,
              recurrence: { cadence: { unit: "day", interval: 1 }, timezone },
            },
            {
              ownership: { kind: "conversation" },
              background: true,
              conversationId: ROOT_CONVERSATION_ID,
            },
          );
      }, context);
      expect((await session.supervise()).acted).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("keeps the next occurrence a recurring instruction armed for itself", async () => {
    const session = await open();
    try {
      const recurrence = { cadence: { unit: "day", interval: 1 }, timezone: "UTC" } as const;
      const source: ScheduledInstruction = {
        id: "schedule:oven",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Check the oven",
        runAt: NOW + MINUTE,
        recurrence,
      };
      // The next occurrence the source armed when it started: the same words and cadence, one day later, and it
      // follows the instruction whose run created it. A chain's own next occurrence is not a duplicate of its source.
      const successor: ScheduledInstruction = {
        id: "schedule:oven:next",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Check the oven",
        runAt: NOW + 24 * 60 * MINUTE,
        recurrence,
        from: "schedule:oven",
      };
      await session.session.commit(async (tx) => {
        for (const each of [source, successor])
          await tx.createTask(DeliverScheduledInstruction, each, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          });
      }, context);
      // Neither is cancelled, so the routine keeps itself alive without a person or a model remembering to.
      expect((await session.supervise()).acted).toEqual([]);
      const live = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => ({
          id: (record.input as ScheduledInstruction).id,
          cancelled: record.abortRequested === true,
        }));
      }, context);
      expect(live).toEqual(
        expect.arrayContaining([
          { id: "schedule:oven", cancelled: false },
          { id: "schedule:oven:next", cancelled: false },
        ]),
      );
    } finally {
      await session.close();
    }
  });

  it("keeps two one-off reminders with the same words when they are due at different times", async () => {
    const session = await open();
    try {
      await session.session.commit(async (tx) => {
        for (const each of [
          { id: "schedule:noon", instruction: "Check the oven", runAt: NOW + 60 * MINUTE },
          { id: "schedule:six", instruction: "Check the oven", runAt: NOW + 8 * 60 * MINUTE },
        ])
          await tx.createTask(
            DeliverScheduledInstruction,
            { conversationId: ROOT_CONVERSATION_ID, ...each },
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          );
      }, context);
      // Different deadlines, so they do different jobs: both wait.
      expect((await session.supervise()).acted).toEqual([]);
      const waiting = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => (record.input as ScheduledInstruction).id).sort();
      }, context);
      expect(waiting).toEqual(["schedule:noon", "schedule:six"]);
    } finally {
      await session.close();
    }
  });

  it("says and stores nothing while the session's work is healthy", async () => {
    const session = await open();
    try {
      const first = await session.supervise();
      expect(first).toMatchObject({ acted: [], woke: [], watched: 0 });
      expect(await session.supervision()).toBeUndefined();
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("arms its own next look and stays armed while nothing is watched", async () => {
    const session = await open();
    try {
      // Nothing is watched, and the session still arms its next look: a session that watches nothing must never look
      // healthy, so the heartbeat is armed whether or not there is work for it.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      const armed = await supervisorTask(session.session);
      expect(armed.record).toMatchObject({ kind: TASK_KIND.supervisor });
      expect(armed.state).toMatchObject({ kind: "sleeping", until: NOW + SUPERVISOR_INTERVAL_MS });
      // Its sleep is a deadline in the harness, so the alarm the session arms carries it across an eviction.
      expect(session.session.wake().at).toBe(NOW + SUPERVISOR_INTERVAL_MS);

      // The supervisor it armed is the session's one: another opportunity arms no second one.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      expect(await supervisorTasks(session.session)).toHaveLength(1);
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("runs its look when its deadline comes and arms its next look", async () => {
    let clock = NOW;
    const session = await open(() => clock);
    try {
      await session.agent.supervisor.ensure(session.session, context);
      const first = await supervisorTask(session.session);
      expect(first.state).toMatchObject({ kind: "sleeping", until: NOW + SUPERVISOR_INTERVAL_MS });

      // Its deadline arrives: the look runs with nothing watched, says nothing, and arms its next look instead of
      // ending — a heartbeat that stopped when the work did would be a session that stopped watching without saying so.
      clock = NOW + SUPERVISOR_INTERVAL_MS;
      session.session.resume();
      await drain(session.session);
      const next = await supervisorTask(session.session);
      expect(next.record.id).toBe(first.record.id);
      expect(next.state).toMatchObject({ kind: "sleeping", until: clock + SUPERVISOR_INTERVAL_MS });
      expect(session.session.wake().at).toBe(clock + SUPERVISOR_INTERVAL_MS);
      expect(session.turns()).toBe(0);
      expect(await heard(session)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("repairs a session that lost its armed wake, at the next opportunity", async () => {
    const session = await open();
    try {
      await session.agent.supervisor.ensure(session.session, context);
      const first = await supervisorTask(session.session);
      // A fault took the supervisor: nothing is armed to look at the session's work, and the session has no wake.
      await session.session.abortTask(first.record.id, context);
      await drain(session.session);
      const { active, at } = session.session.wake();
      expect({ live: (await supervisorTasks(session.session)).length, active, at }).toEqual({
        live: 0,
        active: false,
        at: undefined,
      });

      // The next opportunity repairs it: the session arms a new heartbeat, asleep to its next look.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      const repaired = await supervisorTask(session.session);
      expect(repaired.record.id).not.toBe(first.record.id);
      expect(session.session.wake().at).toBe(NOW + SUPERVISOR_INTERVAL_MS);
    } finally {
      await session.close();
    }
  });

  it("says once, in one sentence, when it cannot arm its next look", async () => {
    const session = await open();
    try {
      // A session that cannot arm its heartbeat says so once, rather than looking healthy or repeating itself.
      expect(
        await session.agent.supervisor.stoppedWatching(
          session.session,
          "the storage refused the task",
          context,
        ),
      ).toBe(true);
      expect(
        await session.agent.supervisor.stoppedWatching(
          session.session,
          "the storage refused the task",
          context,
        ),
      ).toBe(false);
      expect(await heard(session)).toEqual([stoppedWatchingReport("the storage refused the task")]);
      // It is one sentence, and it names what stopped.
      expect(stoppedWatchingReport("the storage refused the task")).toBe(
        "I have stopped watching: nothing is armed to look at this session's work, and arming it failed (the storage refused the task).",
      );
    } finally {
      await session.close();
    }
  });

  it("reports a chain that cannot continue, naming the instruction and why, once", async () => {
    const session = await open();
    try {
      // A recurring instruction whose delivery faulted before it armed its next occurrence: its timezone cannot be
      // read, so the chain stopped and nothing of it is scheduled any more.
      const instruction: ScheduledInstruction = {
        id: "schedule:nightly",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Sweep the open pull requests",
        runAt: NOW - MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Not/AZone" },
      };
      const created = await session.session.commit(
        (tx) =>
          tx.createTask(DeliverScheduledInstruction, instruction, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          }),
        context,
      );
      session.session.resume();
      // The fault ends the delivery after its retries: the terminal receipt is the look's input.
      const ended = await session.session.waitForTask(created, context);
      expect(ended.state).toMatchObject({ status: "terminal", outcome: { status: "faulted" } });

      const first = await session.supervise(NOW + MINUTE);
      expect(first.woke).toEqual(["supervisor:chain:schedule:nightly"]);
      const [sentence] = await heard(session);
      expect(sentence).toContain("[scheduled instruction schedule:nightly]");
      expect(sentence).toContain("Sweep the open pull requests");
      expect(sentence).toContain("stopped");
      // Which instruction stopped, and why: its delivery failed, with the reason the fault recorded.
      expect(sentence).toContain("Invalid time zone");
      expect(sentence).toBe(
        stoppedChainReport(instruction, {
          instruction,
          outcome: "failed",
          reason: (ended.state as { outcome: { error: { message: string } } }).outcome.error
            .message,
        }),
      );
      // Once: a later look reads the same ended delivery and says nothing more.
      expect((await session.supervise(NOW + 2 * MINUTE)).woke).toEqual([]);
      expect((await heard(session)).length).toBe(1);
    } finally {
      await session.close();
    }
  });

  it("says nothing of a chain that carried on past a failed delivery", async () => {
    const session = await open();
    try {
      // A recurring delivery that faulted after its next occurrence was armed: the chain carried on, so nobody hears.
      const failed: ScheduledInstruction = {
        id: "schedule:nightly",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Sweep the open pull requests",
        runAt: NOW - MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Not/AZone" },
      };
      const successor: ScheduledInstruction = {
        id: "schedule:next",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Summarize the open pull requests",
        runAt: NOW + 24 * 60 * MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
        from: "schedule:nightly",
      };
      const failedTask = await session.session.commit(async (tx) => {
        await tx.createTask(DeliverScheduledInstruction, successor, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        });
        return tx.createTask(DeliverScheduledInstruction, failed, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        });
      }, context);
      session.session.resume();
      await session.session.waitForTask(failedTask, context);

      const look = await session.supervise(NOW + MINUTE);
      expect(look.woke).toEqual([]);
      expect(await heard(session)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("reports once a subagent that no task runs any more, and says nothing of one that runs", async () => {
    const session = await open();
    try {
      const conversation = await session.session.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await session.session.commit(async (tx) => {
        const { agents } = await tx.doc(Subagents, ROOT_CONVERSATION_ID);
        agents["sa-1"] = {
          id: "sa-1",
          label: "read the logs",
          task: "Read the logs",
          conversationId: conversation.id,
          sandboxId: "sandbox-sa-1",
          reports: [],
          spawnedBy: 1 as never,
          lastProgressAt: NOW,
          state: "running",
        };
      }, context);
      const first = await session.supervise();
      expect(first.woke).toEqual(["monitor-report:subagent:sa-1"]);
      expect(first.watched).toBe(1);
      expect((await heard(session)).join("\n")).toContain(
        "[subagent sa-1 · read the logs] stopped: no task runs it",
      );
      // A later look, or a restarted one, says it no second time.
      expect((await session.supervise(NOW + 5 * MINUTE)).woke).toEqual([]);
      expect((await session.superviseAgain(NOW + 10 * MINUTE)).woke).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("produces no report at all while it is idle", async () => {
    const session = await open();
    try {
      // A session with nothing to watch: the look reads nothing from GitHub, spends no model turn, and says nothing.
      const idle = await session.supervise(NOW);
      expect(idle).toMatchObject({ watched: 0, acted: [], woke: [] });
      expect(await heard(session)).toEqual([]);
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });
});
