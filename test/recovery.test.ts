import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
  configure,
  createRegistry,
  defineExtension,
  Harness,
  ROOT_CONVERSATION_ID,
  type SubmissionRecord,
  type Storage,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { repoSessionName } from "../src/github/webhook.ts";
import worker from "../src/index.ts";
import { DeliverScheduledInstruction } from "../src/schedule.ts";
import { SUPERVISOR_INTERVAL_MS, createSupervisorExtension } from "../src/supervisor.ts";
import { createWorkItemExtension } from "../src/workitems.ts";
import { TASK_KIND } from "../src/protocol.ts";
import { alarmOnceSettled } from "./alarm.ts";
import { uniqueName } from "./names.ts";

const context = BACKGROUND_CONTEXT;

/**
 * What a Session's cold open may take and still count as arming its look "when it opens": storage, harness and
 * supervisor start on the object's own clock, which a loaded CI runner takes seconds to reach — the 1 s this bound
 * once allowed left main's CI red whenever the runner was slow, with the alarm 4–6 s past it. The property guarded is
 * that the look is one interval out; a missed re-arm would land two intervals out, ten times past this budget.
 */
const COLD_OPEN_MS = 30_000;

const openStorage = (state: DurableObjectState) => openDurableObjectSqliteStorage(state.storage);

/** The supervisor as a test seeds it: the task, without a session's GitHub side or rules. */
const supervisor = createSupervisorExtension({
  workItems: createWorkItemExtension(undefined),
  deployedVersion: () => "",
});

/** Write state as an earlier process would have, beside the live Session's harness, then evict the Session. */
async function seed<T>(
  stub: DurableObjectStub,
  write: (harness: Harness) => Promise<T>,
): Promise<T> {
  const result = await runInDurableObject(stub, async (_instance, state) => {
    // Let the Session finish opening its harness before writing beside it.
    await state.blockConcurrencyWhile(async () => {});
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
    const harness = await Harness.open(
      await openStorage(state),
      { models: createModels(), registry },
      context,
    );
    try {
      await harness.root(context, {
        init: (tx, conversationId) =>
          configure(tx, conversationId, { thinkingLevel: "off", tools: [] }),
      });
      return await write(harness);
    } finally {
      await harness.close(context);
    }
  });
  await evictDurableObject(stub);
  return result;
}

async function openFauxHarness(
  storage: Storage,
  responses: readonly FauxResponseStep[],
): Promise<Harness> {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([...responses]);
  return Harness.open(storage, { models, registry: createRegistry() }, context);
}

/** The alarm the Session holds, once it has armed one: its next look, or an earlier deadline. */
async function heartbeatAlarm(stub: DurableObjectStub): Promise<number> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    if (alarm !== null) return alarm;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the Session never armed its next look");
}

/** The alarm once it differs from `was`: the Session re-armed it after an early one. */
async function rearmedAlarm(stub: DurableObjectStub, was: number): Promise<number | null> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    if (alarm !== was) return alarm;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

/** Ends the session's supervisor as a fault would: its task goes terminal and nothing looks at the work. */
async function endSupervisor(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    // Let the Session finish opening its harness before writing beside it.
    await state.blockConcurrencyWhile(async () => {});
    const registry = createRegistry();
    registry.install(defineExtension({ name: "supervisor", tasks: [supervisor.task] }));
    const harness = await Harness.open(
      await openStorage(state),
      { models: createModels(), registry },
      context,
    );
    try {
      const page = await harness.commit(
        (tx) => tx.scanTasks({ kind: TASK_KIND.supervisor }, 10, undefined),
        context,
      );
      for (const record of page.items) {
        await harness.abortTask(record.id, context);
        await harness.waitForTask(record.id, context);
      }
    } finally {
      await harness.close(context);
    }
  });
}

/** The states of the session's supervisor tasks, as the storage holds them. */
async function supervisorStates(stub: DurableObjectStub): Promise<string[]> {
  return runInDurableObject(stub, async (_instance, state) => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "supervisor", tasks: [supervisor.task] }));
    const harness = await Harness.open(
      await openStorage(state),
      { models: createModels(), registry },
      context,
    );
    try {
      const page = await harness.commit(
        (tx) => tx.scanTasks({ kind: TASK_KIND.supervisor }, 10, undefined),
        context,
      );
      return page.items.map((record) => record.state.status);
    } finally {
      await harness.close(context);
    }
  });
}

describe("session recovery", () => {
  /**
   * The request is never lost: the reopened Session finds the run the lost instance left and settles it, so the person's
   * message is answered, unanswered with a reason, or queued behind a later answer — never gone. What `reason` says
   * here is `no_model`, because the reopened Session gives the conversation the deployment's model, which a test has no
   * credentials for; the answer a retried model call carries is proven at the harness level, in test/eviction.test.ts.
   */
  it("settles a generation an eviction cut off, so the message is never lost", async () => {
    const firstRequestStarted = Promise.withResolvers<void>();
    const interrupted: FauxResponseStep = async (_request, options) => {
      firstRequestStarted.resolve();
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
      });
    };

    const sessionId = uniqueName("in-flight-recovery");
    // The Worker serves the repository's session, so the route reaches the object named for it.
    const repo = `acme/${sessionId}`;
    const stub = env.SESSIONS.getByName(repoSessionName(repo));
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = await openStorage(state);
      const harness = await openFauxHarness(storage, [interrupted]);
      try {
        // The Session opens its main conversation as it arms its next look, so this Harness configures it rather than
        // creating it: `init` applies only to a conversation that is absent.
        const root = await harness.root(context);
        await harness.commit(
          (tx) =>
            configure(tx, root.id, {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              tools: [],
            }),
          context,
        );
        await root.submit(
          {
            type: "input",
            content: "Finish after recovery",
            requestId: "recovery-turn",
          },
          context,
        );
        await firstRequestStarted.promise;
      } finally {
        await harness.close(context);
      }
    });
    await evictDurableObject(stub);

    let settled: SubmissionRecord | undefined;
    const wake = await worker.fetch(
      new Request("https://example.com/api/sessions/repo", { headers: { Upgrade: "websocket" } }),
      { ...env, GITHUB_REPO: repo },
    );
    expect(wake.status).toBe(101);
    wake.webSocket!.accept();
    wake.webSocket!.close(1000, "test setup complete");

    for (let attempt = 0; attempt < 100 && settled === undefined; attempt++) {
      settled = await runInDurableObject(stub, async (_instance, state) => {
        const submission = await (
          await openStorage(state)
        ).submissionByRequest(ROOT_CONVERSATION_ID, "recovery-turn", context);
        return submission?.status === "placed" ? undefined : submission;
      });
    }

    expect(settled).toMatchObject({
      status: "unanswered",
      reason: "no_model",
      entry: expect.any(Number),
    });
  });

  it("re-arms a persisted scheduled instruction after eviction and submits it from the alarm", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("scheduled-instruction-recovery"));
    // Start the Session first: loading the Worker takes seconds on a cold runner, and the deadline must still be
    // ahead when the alarm is read.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
    });
    const runAt = Date.now() + 3_000;
    await seed(stub, (harness) =>
      harness.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:integration",
              conversationId: ROOT_CONVERSATION_ID,
              instruction: "Check the oven",
              runAt,
            },
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          ),
        context,
      ),
    );

    // The reopened Session resumes the delivery, which sleeps; `onWake` moves the alarm to its deadline.
    expect(await alarmOnceSettled(stub, runAt)).toBe(runAt);
    // The live instance keeps no timer for the sleep: only its alarm handler can make the delivery runnable.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, runAt - Date.now()) + 20));
    // The alarm may already have fired by itself; running it again is harmless (alarms are at-least-once).
    await runDurableObjectAlarm(stub);

    let submission: SubmissionRecord | undefined;
    for (let attempt = 0; attempt < 100 && submission === undefined; attempt++) {
      submission = await runInDurableObject(stub, async (_instance, state) =>
        (await openStorage(state)).submissionByRequest(
          ROOT_CONVERSATION_ID,
          "schedule:integration",
          context,
        ),
      );
    }
    expect(submission).toMatchObject({
      conversationId: ROOT_CONVERSATION_ID,
      requestId: "schedule:integration",
      type: "input",
    });
  });

  it("carries the supervisor across evictions, and it arms its next look after each", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("supervisor-cadence"));
    const opened = Date.now();
    // A Session opens with its next look armed, whether or not anything is watched: a supervisor asleep to its first
    // look, whose deadline the alarm carries, or an earlier heartbeat while the open still has work running.
    const first = await heartbeatAlarm(stub);
    expect(first).toBeGreaterThan(opened);
    expect(first).toBeLessThanOrEqual(opened + SUPERVISOR_INTERVAL_MS + COLD_OPEN_MS);
    expect(await supervisorStates(stub)).toEqual(["sleeping"]);

    // A restart does not push the look a whole interval out: its deadline is the one the first instance armed.
    await evictDurableObject(stub);
    const after = await heartbeatAlarm(stub);
    expect(after).toBeLessThanOrEqual(opened + SUPERVISOR_INTERVAL_MS + COLD_OPEN_MS);
    expect(await supervisorStates(stub)).toEqual(["sleeping"]);

    // An early alarm, before the look's time: the handler reports nothing to do and re-arms the look's own deadline,
    // so the heartbeat is never left with nothing armed.
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const next = await heartbeatAlarm(stub);
    expect(next).toBeGreaterThan(Date.now());
    expect(await supervisorStates(stub)).toEqual(["sleeping"]);
  });

  it("re-arms an early alarm to the session's next look", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("early-platform-alarm"));
    const opened = Date.now();
    // A live, idle Session: its next look is armed, and `onWake` reports nothing to do.
    expect(await heartbeatAlarm(stub)).toBeLessThanOrEqual(
      opened + SUPERVISOR_INTERVAL_MS + COLD_OPEN_MS,
    );
    const early = Date.now() + 30_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(early));

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // The handler arms a heartbeat before resuming, then re-arms from the Harness, whose next look is still ahead.
    const rearmed = await rearmedAlarm(stub, early);
    expect(rearmed).not.toBe(early);
    expect(rearmed).toBeLessThanOrEqual(opened + SUPERVISOR_INTERVAL_MS + COLD_OPEN_MS);
  });

  it("repairs a heartbeat that a fault took, when the Session opens again", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("supervisor-repair"));
    expect(await heartbeatAlarm(stub)).toBeGreaterThan(0);
    // A fault ends the supervisor, so nothing is armed to look at the session's work.
    await endSupervisor(stub);
    await evictDurableObject(stub);

    // The next opportunity — the Session opening — arms a new heartbeat instead of going quiet.
    const opened = Date.now();
    const armed = await heartbeatAlarm(stub);
    expect(armed).toBeGreaterThan(opened);
    expect(armed).toBeLessThanOrEqual(opened + SUPERVISOR_INTERVAL_MS + COLD_OPEN_MS);
    expect((await supervisorStates(stub)).sort()).toEqual(["sleeping", "terminal"]);
  });
});
