import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  configure,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTask,
  Harness,
  ROOT_CONVERSATION_ID,
  type SubmissionRecord,
  type Storage,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it, vi } from "vitest";
import { createChatHarnessOptions } from "../src/chat.ts";
import { repoSessionName } from "../src/workspaces.ts";
import worker from "../src/index.ts";
import { DeliverScheduledInstruction } from "../src/schedule.ts";
import { SUPERVISOR_INTERVAL_MS, createSupervisorExtension } from "../src/supervisor.ts";
import { Anchor } from "../src/subagents.ts";
import { TASK_KIND } from "../src/protocol.ts";
import { alarmOnceSettled } from "./alarm.ts";
import { crashable, wroteAssistant } from "./crash.ts";
import { uniqueName } from "./names.ts";

const context = BACKGROUND_CONTEXT;

const openStorage = (state: DurableObjectState) => openDurableObjectSqliteStorage(state.storage);

/** The supervisor as a test seeds it: the task alone. */
const supervisor = createSupervisorExtension({});

/**
 * The work items as a session stored them before they left the core (ADR 0001), rebuilt here because their code is
 * gone: the document under its kind and version, and its tasks under their kinds. A run sleeps an hour, as one waiting
 * on a pull request's checks did; a triage and an acknowledgement wait on their turn.
 */
type StoredItem = {
  readonly issue?: number;
  readonly id?: string;
  readonly title: string;
  readonly status: string;
  readonly conversationId: number;
  readonly sandboxId: string;
  readonly prUrl?: string;
};
const StoredWorkItems = defineDoc<{
  items: Record<string, StoredItem>;
  triage?: { conversationId: number };
}>({
  kind: "app.work-items",
  version: 3,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => false,
});
const sleepingStandIn = (name: string) =>
  defineTask<{ id: string }, { phase: "wait" }, null>({
    name,
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: (_task, runtime, context) =>
        runtime.sleepUntil(runtime.now() + 60 * 60_000, { phase: "wait" }, context),
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
const StoredRun = sleepingStandIn("app.work-item-run");
const StoredTriage = sleepingStandIn("app.triage");
const StoredAck = sleepingStandIn("app.work-item-ack");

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

/** The session's supervisor tasks as the storage holds them: each one's status, and while it sleeps, its next look. */
async function supervisors(
  stub: DurableObjectStub,
): Promise<Array<{ readonly status: string; readonly until?: number }>> {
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
      return page.items.map(({ state }) =>
        state.status === "sleeping"
          ? { status: state.status, until: state.until }
          : { status: state.status },
      );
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

  it("finishes a saved OpenDesign compaction through OpenCode Go after reopening", async () => {
    const legacyModel = { provider: "opendesign", modelId: "deepseek-v4.1-flash" };
    const currentModel = { ...legacyModel, provider: "opencode-go" };
    const started = Promise.withResolvers<void>();
    const legacyProvider = fauxProvider({
      provider: legacyModel.provider,
      models: [{ id: legacyModel.modelId }],
    });
    legacyProvider.setResponses([
      fauxAssistantMessage("Earlier answer"),
      fauxAssistantMessage("Recent answer"),
      (_transcript, options) => {
        const signal = options?.signal;
        if (signal === undefined) throw new Error("Compaction has no abort signal");
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          started.resolve();
        });
      },
    ]);
    const legacyModels = createModels();
    legacyModels.setProvider(legacyProvider.provider);
    const storage = new MemoryStorage();
    // Keep the store open across the old host's shutdown.
    const { storage: persistent } = crashable(storage, []);
    const old = await Harness.open(
      persistent,
      { models: legacyModels, registry: createRegistry() },
      context,
    );
    const root = await old.root(context);
    let compaction;
    try {
      await root.commit(
        (tx) =>
          configure(tx, root.id, { model: legacyModel, compaction: { keepRecentTokens: 16 } }),
        context,
      );
      for (const label of ["Earlier", "Recent"]) {
        const turn = await root.submit(
          { type: "input", content: `${label} request ${"details ".repeat(64)}`, requestId: label },
          context,
        );
        expect(await turn.wait(context)).toMatchObject({ status: "done" });
      }
      compaction = await root.compact(undefined, context);
      // The old host has durably picked its model before the summary request starts.
      const outcome = old.waitForTask(compaction, context);
      await Promise.race([
        started.promise,
        outcome.then((value) => {
          throw new Error(`Compaction ended before the legacy request: ${JSON.stringify(value)}`);
        }),
      ]);
      await root.commit((tx) => configure(tx, root.id, { model: currentModel }), context);
    } finally {
      await old.close(context);
    }

    vi.stubEnv("OPENCODE_API_KEY", "test-opencode-key");
    const summary = "Recovered earlier conversation history";
    const requestedUrls: string[] = [];
    const serveSummary: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      const chunk = {
        id: "recovered-summary",
        object: "chat.completion.chunk",
        model: currentModel.modelId,
        choices: [{ index: 0, delta: { content: summary }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    vi.stubGlobal("fetch", serveSummary);
    const reopened = await Harness.open(persistent, createChatHarnessOptions(), context);
    try {
      expect(await reopened.waitForTask(compaction, context)).toMatchObject({
        state: { status: "terminal", outcome: { status: "completed" } },
      });
      expect(requestedUrls).toEqual([
        "https://opencode.ai/inference/go/openai/v1/chat/completions",
      ]);
      const { items } = await storage.scanEntries(
        { conversationId: root.id },
        20,
        undefined,
        context,
      );
      const compacted = items.find((entry) => entry.kind === "pi.compaction");
      expect(JSON.stringify(compacted?.model)).toContain(summary);
    } finally {
      await reopened.close(context);
      await storage.close(context);
    }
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
    const [look] = await supervisors(stub);
    expect(look).toEqual({ status: "sleeping", until: expect.any(Number) });
    expect(look!.until).toBeLessThanOrEqual(Date.now() + SUPERVISOR_INTERVAL_MS);
    expect(first).toBeGreaterThan(opened);
    expect(first).toBeLessThanOrEqual(look!.until!);

    // A restart does not push the look a whole interval out: its deadline is the one the first instance armed.
    await evictDurableObject(stub);
    const after = await heartbeatAlarm(stub);
    expect(await supervisors(stub)).toEqual([look]);
    expect(after).toBeLessThanOrEqual(look!.until!);

    // An early alarm, before the look's time: the handler reports nothing to do and re-arms the look's own deadline,
    // so the heartbeat is never left with nothing armed.
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const next = await heartbeatAlarm(stub);
    expect(next).toBeGreaterThan(Date.now());
    expect((await supervisors(stub)).map(({ status }) => status)).toEqual(["sleeping"]);
  });

  it("re-arms an early alarm to the session's next look", async () => {
    const stub = env.SESSIONS.getByName(uniqueName("early-platform-alarm"));
    // A live, idle Session: its next look is armed, and `onWake` reports nothing to do.
    const armed = await heartbeatAlarm(stub);
    const [look] = await supervisors(stub);
    expect(look).toEqual({ status: "sleeping", until: expect.any(Number) });
    expect(armed).toBeLessThanOrEqual(look!.until!);
    const early = Date.now() + 30_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(early));

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // The handler arms a heartbeat before resuming, then re-arms from the Harness, whose next look is still ahead.
    const rearmed = await rearmedAlarm(stub, early);
    expect(rearmed).not.toBe(early);
    expect(rearmed).toBe(look!.until);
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
    const tasks = await supervisors(stub);
    expect(tasks.map(({ status }) => status).sort()).toEqual(["sleeping", "terminal"]);
    const look = tasks.find(({ status }) => status === "sleeping")!.until!;
    expect(look).toBeLessThanOrEqual(Date.now() + SUPERVISOR_INTERVAL_MS);
    expect(armed).toBeGreaterThan(opened);
    expect(armed).toBeLessThanOrEqual(look);
  });

  it("opens a session whose work items were in flight, and retires them", async () => {
    const sessionId = uniqueName("retired-work");
    const repo = `acme/${sessionId}`;
    const stub = env.SESSIONS.getByName(repoSessionName(repo));
    const open = () =>
      worker.fetch(
        new Request("https://example.com/api/sessions/repo", { headers: { Upgrade: "websocket" } }),
        { ...env, GITHUB_REPO: repo },
      );
    const first = await open();
    expect(first.status).toBe(101);
    first.webSocket!.accept();
    first.webSocket!.close(1000, "opened once before the work items are seeded");

    const seeded = await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      // The seeded state predates the cleanup.
      await state.storage.delete("retired-coding-state-purged");
      const registry = createRegistry();
      registry.install(defineExtension({ name: "subagents", tasks: [Anchor] }));
      registry.install(
        defineExtension({ name: "work-items", tasks: [StoredRun, StoredTriage, StoredAck] }),
      );
      const harness = await Harness.open(
        await openStorage(state),
        { models: createModels(), registry },
        context,
      );
      try {
        await harness.root(context);
        return await harness.commit(async (tx) => {
          const owner = await tx.createTask(Anchor, null, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
          });
          const owned = { ownership: { kind: "task", taskId: owner } } as const;
          const workerConversation = await tx.createConversation(owned);
          const triageConversation = await tx.createConversation(owned);
          await tx.appendEntry(workerConversation.id, {
            kind: "app.test-entry",
            data: "the worker's history",
          });
          const doc = await tx.doc(StoredWorkItems);
          doc.items["7"] = {
            issue: 7,
            title: "Fix the typo",
            status: "done",
            conversationId: workerConversation.id,
            sandboxId: "sandbox-7",
            prUrl: "https://github.com/acme/widgets/pull/8",
          };
          doc.triage = { conversationId: triageConversation.id };
          const background = {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          } as const;
          const tasks = [
            await tx.createTask(StoredRun, { id: "7" }, background),
            await tx.createTask(StoredTriage, { id: "t1" }, background),
            await tx.createTask(StoredAck, { id: "7" }, background),
          ];
          return { worker: workerConversation.id, triage: triageConversation.id, tasks };
        }, context);
      } finally {
        await harness.close(context);
      }
    });

    // The worker is in the middle of a turn when its host dies: the model's answer was never recorded, and a second
    // message waits behind it.
    const inFlight = await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const crash = crashable(await openStorage(state), [wroteAssistant]);
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const harness = await openFauxHarness(crash.storage, [
        async () => {
          asked.resolve();
          await answer.promise;
          return fauxAssistantMessage([fauxText("Pushed the fix.")]);
        },
      ]);
      await harness.commit(
        (tx) =>
          configure(tx, seeded.worker, {
            model: { provider: "faux", modelId: "faux-1" },
            tools: [],
          }),
        context,
      );
      const conversation = (await harness.conversation(seeded.worker, context))!;
      const running = await conversation.submit(
        { type: "input", content: "Fix the typo" },
        context,
      );
      await asked.promise;
      const queued = await conversation.submit(
        { type: "input", content: "And open the pull request", whenBusy: "followUp" },
        context,
      );
      answer.resolve();
      await crash.died();
      await harness.closed;
      return { running: running.id, queued: queued.id };
    });
    await evictDurableObject(stub);

    // The session opens, and the person reaches it.
    const reopened = await open();
    expect(reopened.status).toBe(101);
    const socket = reopened.webSocket!;
    const frames: unknown[] = [];
    const waiters: Array<() => void> = [];
    socket.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)));
      for (const wake of waiters.splice(0)) wake();
    });
    socket.accept();
    const frame = async <T>(match: (value: T) => boolean): Promise<T> => {
      for (;;) {
        const found = frames.find((value) => match(value as T));
        if (found !== undefined) return found as T;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };
    const snapshot = await frame<{ type: string; session: Record<string, unknown> }>(
      ({ type }) => type === "session.snapshot",
    );
    expect(snapshot.session.workItems).toBeUndefined();
    for (const id of [seeded.worker, seeded.triage])
      expect(snapshot.session.conversations).not.toContainEqual(expect.objectContaining({ id }));

    const answer = async (requestId: string, conversationId: number) => {
      socket.send(
        JSON.stringify({ type: "prompt.submit", requestId, conversationId, content: "Go on" }),
      );
      return frame<{ type: string; requestId?: string; ok?: boolean; error?: { code: string } }>(
        (value) => value.type === "command.result" && value.requestId === requestId,
      );
    };
    // The main conversation still takes a person's message.
    expect(await answer("to-the-main-chat", ROOT_CONVERSATION_ID)).toMatchObject({ ok: true });
    socket.close(1000, "test complete");

    // Reopening twice preserves Main and leaves no work-item records or in-flight submissions.
    await evictDurableObject(stub);
    const again = await open();
    expect(again.status).toBe(101);
    again.webSocket!.accept();
    again.webSocket!.close(1000, "opened again");
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = await openStorage(state);
      expect(await storage.conversation(ROOT_CONVERSATION_ID, context)).toBeDefined();
      for (const id of [seeded.worker, seeded.triage])
        expect(await storage.conversation(id, context)).toBeUndefined();
      for (const id of seeded.tasks) expect(await storage.task(id, context)).toBeUndefined();
      for (const id of [inFlight.running, inFlight.queued])
        expect(await storage.submission(id, context)).toBeUndefined();
      expect(
        (
          await storage.scanDocuments(
            { scope: { kind: "session" }, kind: "app.work-items", at: "current" },
            1,
            undefined,
            context,
          )
        ).items,
      ).toHaveLength(0);
    });
  });
});
