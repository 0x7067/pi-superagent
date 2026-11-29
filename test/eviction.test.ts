import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { TASK_KIND } from "../src/protocol.ts";
import {
  DeliverScheduledInstruction,
  RoutineRuns,
  ScheduleDeliveries,
  type ScheduledInstruction,
} from "../src/schedule.ts";
import { createChangeScheduleTool } from "../src/tools.ts";
import { type Boundary, crashable, endsTask, wroteAssistant } from "./crash.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
/** The instant the harness clock reads unless a test moves it. */
const NOW = 1_800_000_000_000;

/** A clock the test moves, so a retry's backoff costs no wall clock. */
type Clock = { at: number };

/** A session over the storage the test hands it, answering with one scripted model. */
async function open(
  storage: Storage,
  clock: Clock,
  step: FauxResponseStep,
  changeSchedules: boolean | "legacy" = false,
) {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 20 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let harness: Harness;
  const change = createChangeScheduleTool(() => harness);
  const legacyChange: typeof change = {
    ...change,
    // The previous tool could publish the replacement separately, without marking the old task for stop.
    execute: async ({ id }, api, callContext) => {
      const task = await api.commit(async (tx) => {
        const { items } = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10);
        const previous = items.find((item) => (item.input as ScheduledInstruction).id === id);
        if (previous === undefined) throw new Error("Missing the original reminder");
        const original = previous.input as ScheduledInstruction;
        await tx.createTask(
          DeliverScheduledInstruction,
          {
            ...original,
            id: "schedule:" + api.taskId,
            routine: original.id,
            runAt: NOW + 7_200_000,
          },
          { ownership: { kind: "conversation" }, background: true },
        );
        return previous.id;
      }, callContext);
      await harness.abortTask(task, callContext);
      throw new Error("The simulated previous host should have stopped before replying");
    },
  };
  const tools = changeSchedules ? [changeSchedules === "legacy" ? legacyChange : change] : [];
  registry.install(
    defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction], tools }),
  );
  harness = await Harness.open(
    storage,
    // A retry with no backoff: the test moves the clock rather than waiting on it.
    { models, registry, now: () => clock.at, settings: { retry: { baseDelayMs: 0 } } },
    context,
  );
  const root = await harness.root(context, {
    agent: { model: { provider: "faux", modelId: "faux-1" }, tools },
  });
  return { harness, root };
}

/**
 * Runs what the harness can run, moving the clock past every deadline it sleeps on, until `done` holds. Answers
 * whether it held, so a test asserts the outcome rather than the waiting.
 */
async function until(
  harness: Harness,
  clock: Clock,
  done: () => Promise<boolean>,
): Promise<boolean> {
  for (let round = 0; round < 12; round++) {
    clock.at += 60 * 60_000;
    harness.resume();
    await drain(harness);
    if (await done()) return true;
  }
  return false;
}

/**
 * Runs what the harness can run, moving the clock past every deadline it sleeps on, until the storage fails under it:
 * the death the test set a boundary for. Answers nothing, so a host that never dies fails the test here.
 */
async function runToCrash(harness: Harness, clock: Clock): Promise<void> {
  for (let round = 0; round < 12; round++) {
    clock.at += 60 * 60_000;
    harness.resume();
    try {
      await drain(harness);
    } catch {
      // The storage failed under the harness: its pending waits reject with SessionFailed and the host is gone, which
      // is what the boundary asked for. Whether the work survived is what the assertions after the restart decide.
      return;
    }
  }
  throw new Error("the host did not die at the boundary the test set");
}

/** Every entry the conversation holds, newest first. */
async function entries(harness: Harness, conversation: Conversation) {
  return await harness.commit(
    async (tx) => (await tx.scanEntries({ conversationId: conversation.id }, 200)).items,
    context,
  );
}

/** The kinds of a transcript, oldest first. */
const kinds = (transcript: readonly { readonly kind: string }[]) =>
  transcript.map(({ kind }) => kind).toReversed();

/** A delivery due now: the task a scheduled instruction leaves waiting, started as a commit alone cannot. */
const deliverAtOnce = async (
  harness: Harness,
  root: Conversation,
  input: { readonly id: string; readonly instruction: string },
): Promise<void> => {
  await harness.commit(
    (tx) =>
      tx.createTask(
        DeliverScheduledInstruction,
        { conversationId: root.id, runAt: NOW - 1, ...input },
        { ownership: { kind: "conversation" }, background: true, conversationId: root.id },
      ),
    context,
  );
  harness.resume();
};

const deliveryStates = async (harness: Harness) =>
  (
    await harness.commit((tx) => tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10), context)
  ).items.map(({ state }) => state);

describe("what an eviction leaves", () => {
  it("resumes a model call it cut off, and the person reads one answer", async () => {
    const storage = new MemoryStorage();
    const clock: Clock = { at: NOW };
    const asked: string[] = [];
    // The host dies at the commit that would record the model's answer: the request it was in the middle of is lost,
    // and every commit after it too.
    const crash = crashable(storage, [wroteAssistant]);
    const step: FauxResponseStep = (request) => {
      const last = request.messages.findLast((message) => (message.role as string) !== "system");
      asked.push(typeof last?.content === "string" ? last.content : "asked");
      return fauxAssistantMessage([fauxText("Hello from the restarted host.")]);
    };

    const first = await open(crash.storage, clock, step);
    const submission = await first.root.submit(
      { type: "input", content: "[Alice]\nSay hello", requestId: "turn-1" },
      context,
    );
    await crash.died();
    await first.harness.closed;

    crash.revive();
    const second = await open(crash.storage, clock, step);
    const settled = await until(second.harness, clock, async () => {
      const record = await second.harness.commit((tx) => tx.submission(submission.id), context);
      return record !== undefined && record.status !== "placed";
    });

    expect(settled).toBe(true);
    expect(
      await second.harness.commit((tx) => tx.submission(submission.id), context),
    ).toMatchObject({ status: "done", type: "input" });
    // The model was asked twice: the attempt the crash cut off, and the one that answered. Only the answer is
    // durable, so the person reads exactly one of them.
    expect(asked).toEqual(["[Alice]\nSay hello", "[Alice]\nSay hello"]);
    expect(kinds(await entries(second.harness, second.root))).toEqual(["pi.user", "pi.assistant"]);
    await second.harness.close(context);
  });

  it.each([true, "legacy"] as const)(
    "recovers one replacement after interruption before abort (%s)",
    async (previousHost) => {
      const clock: Clock = { at: NOW };
      const original = "schedule:original";
      const crash = crashable(new MemoryStorage(), [
        (writes) =>
          writes.some(
            (write) =>
              write.type === "task" &&
              write.value.kind === TASK_KIND.scheduledDelivery &&
              (write.value.input as ScheduledInstruction).id === original &&
              write.value.abortRequested === true,
          ),
        ...(previousHost === "legacy"
          ? [
              ((writes) =>
                writes.some(
                  (write) =>
                    write.type === "task" &&
                    write.value.kind === TASK_KIND.scheduledDelivery &&
                    (write.value.input as ScheduledInstruction).id === original &&
                    write.value.state.status === "terminal",
                )) satisfies Boundary,
            ]
          : []),
      ]);
      const first = await open(
        crash.storage,
        clock,
        () =>
          fauxAssistantMessage(
            [fauxToolCall("change_schedule", { id: original, delaySeconds: 7200 })],
            { stopReason: "toolUse" },
          ),
        previousHost,
      );
      await first.root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: original,
              instruction: "Check the oven.",
              conversationId: first.root.id,
              runAt: NOW + 60_000,
              recurrence: { cadence: { unit: "hour", interval: 4 }, timezone: "UTC" },
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
      const request = await first.root.submit(
        {
          type: "input",
          content: "Move the oven reminder by two hours.",
          requestId: "move-reminder",
        },
        context,
      );
      await crash.died();
      await first.harness.closed;

      crash.revive();
      clock.at = NOW + 60_000;
      const resumedAt = clock.at;
      const reopen = () =>
        open(
          crash.storage,
          clock,
          () => fauxAssistantMessage([fauxText("The reminder moved.")]),
          true,
        );
      let second = await reopen();
      if (previousHost === "legacy") {
        second.harness.resume();
        // drain rejects when the injected storage fault closes the Harness.
        await drain(second.harness).catch(() => undefined);
        await crash.died();
        await second.harness.closed;
        crash.revive();
        clock.at += 60_000;
        second = await reopen();
      }
      try {
        await drain(second.harness);
        expect(
          await second.harness.commit((tx) => tx.submission(request.id), context),
        ).toMatchObject({ status: "done" });
        const originalSubmission = await second.harness.commit(
          (tx) => tx.submissionByRequest(second.root.id, original),
          context,
        );
        const history = await second.harness.snapshot(
          RoutineRuns,
          second.root.id,
          original,
          context,
        );
        const expectedStatus = previousHost === "legacy" ? "done" : undefined;
        const expectedOutcomes =
          previousHost === "legacy" ? [[original, "succeeded", resumedAt]] : [];
        expect(originalSubmission?.status).toBe(expectedStatus);
        expect((history?.runs ?? []).map(({ id, outcome, at }) => [id, outcome, at])).toEqual(
          expectedOutcomes,
        );
        const live = (await second.harness.inspect(context)).tasks.filter(
          ({ record }) => record.kind === TASK_KIND.scheduledDelivery,
        );
        expect(live.map(({ record }) => record.input)).toEqual([
          expect.objectContaining({
            routine: original,
            instruction: "Check the oven.",
            runAt: NOW + 7_200_000,
          }),
        ]);
        const text = (await entries(second.harness, second.root))
          .flatMap((entry) => entry.model ?? [])
          .filter((message) => message.role === "toolResult");
        expect(text).toEqual([expect.objectContaining({ isError: false })]);
        const result = JSON.stringify(text[0]?.content);
        const replacement = live[0]?.record.input as ScheduledInstruction;
        expect(result).toContain(replacement.id);
      } finally {
        await second.harness.close(context);
      }
    },
  );

  it("delivers a scheduled instruction once, though an eviction cut off its call and then its record", async () => {
    const storage = new MemoryStorage();
    const clock: Clock = { at: NOW };
    const instruction = "Scheduled instruction due now:\n\nCheck the oven";
    // First the commit that would record the delivery's answer, then the commit that would end the delivery task: two
    // boundaries a restart has to survive without answering twice.
    const crash = crashable(storage, [
      wroteAssistant,
      (writes) => endsTask(writes, TASK_KIND.scheduledDelivery),
    ]);
    const step: FauxResponseStep = () => fauxAssistantMessage([fauxText("The oven is off.")]);

    const first = await open(crash.storage, clock, step);
    await deliverAtOnce(first.harness, first.root, { id: "schedule:1", instruction });
    await crash.died();
    await first.harness.closed;

    crash.revive();
    const second = await open(crash.storage, clock, step);
    // The delivery resumes the answer the first host lost and dies again on the commit that would end it.
    await runToCrash(second.harness, clock);
    await second.harness.closed;

    crash.revive();
    const third = await open(crash.storage, clock, step);
    const finished = await until(third.harness, clock, async () => {
      const states = await deliveryStates(third.harness);
      return states.length === 1 && states[0]!.status === "terminal";
    });

    expect(finished).toBe(true);
    // The instruction was submitted once and answered once, the delivery record is gone, and nothing waits again: a
    // delivery asked for twice finds the submission its request id already made.
    expect(kinds(await entries(third.harness, third.root))).toEqual(["pi.user", "pi.assistant"]);
    expect((await third.harness.snapshot(ScheduleDeliveries, context))?.active).toEqual([]);
    expect(
      await third.harness.commit(
        (tx) => tx.submissionByRequest(third.root.id, "schedule:1"),
        context,
      ),
    ).toMatchObject({ status: "done" });
    await third.harness.close(context);
  });
});
