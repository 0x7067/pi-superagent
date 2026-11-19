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
import { createSupervisorExtension } from "../src/supervisor.ts";
import { createWorkItemExtension } from "../src/workitems.ts";
import { TASK_KIND } from "../src/protocol.ts";
import { alarmOnceSettled } from "./alarm.ts";
import { uniqueName } from "./names.ts";

const context = BACKGROUND_CONTEXT;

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
        const root = await harness.root(context, {
          init: (tx, conversationId) =>
            configure(tx, conversationId, {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              tools: [],
            }),
        });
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

  it("carries the supervisor across evictions, and it looks when it said it would", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("supervisor-cadence"));
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
    });
    // A session that was watching work when the last instance went away leaves a supervisor asleep until its next look.
    const everyMs = 3_000;
    await seed(stub, (harness) =>
      harness.commit(
        (tx) =>
          tx.createTask(
            supervisor.task,
            { everyMs },
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          ),
        context,
      ),
    );

    // Its sleep is the only deadline, so the alarm the session arms is the look's own time.
    let alarm: number | null = null;
    for (let attempt = 0; attempt < 2000 && alarm === null; attempt++) {
      alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      if (alarm === null) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now() + everyMs + 1_000);

    // A restart keeps that time: it does not look a whole interval after it started.
    await evictDurableObject(stub);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
      alarm,
    );

    // The look runs from the alarm; nothing was alive to watch, so the supervisor ends and the session keeps no alarm.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, alarm! - Date.now()) + 50));
    await runDurableObjectAlarm(stub);
    expect(await alarmOnceSettled(stub, null)).toBeNull();
    const states = await runInDurableObject(stub, async (_instance, state) => {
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
    expect(states).toEqual(["terminal"]);
  });

  it("clears an early alarm that finds an idle Session", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("early-platform-alarm"));
    // A live, idle Session: `onWake` reports nothing to do, and does not report it again unchanged.
    expect(await alarmOnceSettled(stub, null)).toBeNull();
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.setAlarm(Date.now() + 30_000),
    );

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // The handler arms a heartbeat before resuming, then re-arms from the Harness, which has no work.
    expect(await alarmOnceSettled(stub, null)).toBeNull();
  });
});
