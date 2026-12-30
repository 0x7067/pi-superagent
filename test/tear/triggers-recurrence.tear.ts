import { timingSafeEqual } from "node:crypto";
import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import {
  createTrigger,
  createTriggerExtension,
  deleteTrigger,
  deliverWebhook,
  TriggerBatches,
  Triggers,
} from "../../src/triggers.ts";
import { triggerPath, SLACK_EVENTS_HOOK } from "../../src/trigger-path.ts";
import { drain } from "../drain.ts";
import strict from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { nextRecurrenceRunAt, type ScheduleRecurrence } from "../../src/recurrence.ts";
import { utcDay } from "../../src/utc-day.ts";
import {
  DeliverScheduledInstruction,
  pauseInstruction,
  resumeInstruction,
  cancelInstruction,
} from "../../src/schedule.ts";
import { retireWorkItems } from "../../src/retired-work.ts";
import { SandboxAssignment } from "../../src/subagents.ts";

// Workers exposes this primitive on SubtleCrypto. Bun exposes it through node:crypto.
if (!crypto.subtle.timingSafeEqual) Object.assign(crypto.subtle, { timingSafeEqual });

async function openHooks() {
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage([fauxText("Done")]),
    fauxAssistantMessage([fauxText("Done")]),
  ]);
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(createTriggerExtension({ url: triggerPath }).extension);
  const clock = { now: Date.UTC(2026, 0, 1), paused: false };
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, now: () => clock.now },
    context,
  );
  const root = await harness.root(context);
  await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, context);
  const { trigger, key } = await createTrigger(
    harness,
    {
      conversationId: root.id,
      instruction: "Report",
      by: "owner",
      attributes: { batchMinutes: 5 },
    },
    async (id) => id === root.id,
    context,
  );
  return { clock, harness, root, trigger, key };
}
type HookAction = { op: "a" | "b" | "pause" | "resume" | "delete" | "wake" };
type HookSnapshot = { deleted: boolean; queued: string[]; sent: string[] };
const hooks = host<Awaited<ReturnType<typeof openHooks>>, HookAction, string, HookSnapshot>({
  open: openHooks,
  async act({ clock, harness, trigger, key }, { op }) {
    switch (op) {
      case "delete":
        return String(await deleteTrigger(harness, trigger.id, context));
      case "wake":
        clock.now += 300000;
        harness.resume();
        return op;
      case "pause":
      case "resume":
        clock.paused = op === "pause";
        return op;
      default: {
        const outcome = await deliverWebhook(
          harness,
          {
            triggerId: trigger.id,
            key,
            event: { source: "webhook", body: "payload-" + op, deliveryId: op },
          },
          () => (clock.paused ? { until: clock.now + 60000 } : undefined),
          context,
        );
        return outcome.kind === "accepted" && outcome.duplicate ? "duplicate" : outcome.kind;
      }
    }
  },
  async observe({ harness, root }) {
    await drain(harness);
    const batches = await harness.snapshot(TriggerBatches, root.id, context);
    const triggers = await harness.snapshot(Triggers, root.id, context);
    const entries = await harness.commit(
      (tx) => tx.scanEntries({ conversationId: root.id }, 100),
      context,
    );
    const sent = entries.items.flatMap((entry) =>
      entry.model?.[0]?.role === "user"
        ? (JSON.stringify(entry.model[0].content).match(/payload-[ab]/g) ?? [])
        : [],
    );
    return {
      deleted: triggers?.triggers.length === 0,
      queued: batches?.batches.flatMap((b) => b.events.map((e) => e.body)) ?? [],
      sent,
    };
  },
  close: ({ harness }) => harness.close(context),
});
export default test<HookAction, { accepted: string[] }, { hooks: typeof hooks }>({
  id: "webhooks",
  maxSteps: 10,
  concurrency: 3,
  hosts: { hooks },
  state: () => ({ accepted: [] }),
  choices: () =>
    (["a", "b", "pause", "resume", "delete", "wake"] as const).map((op) =>
      choice<HookAction>({ op }, op === "a" ? 4 : op === "b" ? 2 : 1),
    ),
  act(w, a) {
    w.hosts.hooks.send(a);
  },
  reply(w, sent, reply) {
    if (reply === "accepted") w.state.accepted.push("payload-" + sent.action.op);
  },
  check(w) {
    const { deleted, queued, sent } = w.snapshots.hooks;
    assert(!deleted || queued.length === 0, "deleted-batch");
    const all = [...queued, ...sent];
    assert(new Set(w.state.accepted).size === w.state.accepted.length, "accepted-once");
    assert(new Set(all).size === all.length, "delivered-once");
    assert(
      all.every((body) => w.state.accepted.includes(body)) &&
        (deleted || all.length === w.state.accepted.length),
      "admitted-events",
    );
  },
});

if (import.meta.main && (!process.env.TEAR_PROPERTY || process.env.TEAR_PROPERTY === "path")) {
  property(
    gen.int({ min: 1, max: 999_999_999 }),
    gen.constantFrom("../", "&key=x", "#", "?", "\\", "%2f", "%2e%2e", "\n", " ", "/"),
    gen.bool(),
    (bot, fragment, inWorkspace) => {
      const id = `${bot}-${"a".repeat(32)}`;
      const workspace = "00000000-0000-4000-8000-000000000000";
      const hook = inWorkspace ? SLACK_EVENTS_HOOK : id;
      strict.equal(triggerPath(hook), `/api/hooks/${hook}`, "hook-path");
      strict.equal(
        triggerPath(hook, { workspace }),
        `/api/hooks/${hook}?workspace=${workspace}`,
        "workspace-hook-path",
      );
      strict.throws(
        () =>
          inWorkspace
            ? triggerPath(hook, { workspace: "ws" + fragment })
            : triggerPath(fragment + hook),
        TypeError,
        "reject-hook-injection",
      );
    },
  )
    .example([1, "../", false])
    .check({ testId: "trigger-path", maxRuns: 300 });
}

if (import.meta.main && (!process.env.TEAR_PROPERTY || process.env.TEAR_PROPERTY === "calendar")) {
  const day = 86_400_000;
  property(
    gen.constantFrom(
      "2024-01-31T12:00Z",
      "2023-01-31T12:00Z",
      "2024-02-29T12:00Z",
      "2024-03-09T07:30Z",
      "2024-11-02T05:30Z",
      "1969-12-31T23:59:59.999Z",
      "+010000-01-31T12:00Z",
      "0098-01-31T12:00Z",
    ),
    gen.constantFrom("UTC", "America/New_York", "Asia/Kathmandu", "Australia/Lord_Howe"),
    gen.constantFrom("day", "week", "month", "hour", "minute", "sunday"),
    gen.int({ min: 0, max: 35 }),
    (anchor, timezone, kind, elapsed) => {
      const previous = Date.parse(anchor);
      const now = previous + elapsed * day;
      const rule: ScheduleRecurrence =
        kind === "sunday"
          ? { cadence: { unit: "day", interval: 1 }, days: ["sun"], time: "02:30", timezone }
          : { cadence: { unit: kind, interval: kind === "minute" ? 5 : 1 }, timezone };
      const next = nextRecurrenceRunAt(previous, rule, now);
      const bound = {
        minute: 300_000,
        hour: 3_600_000,
        day: 2 * day,
        week: 8 * day,
        sunday: 8 * day,
        month: 32 * day,
      }[kind];
      strict(next > now && next <= now + bound, "next deadline within cadence");
      strict.equal(nextRecurrenceRunAt(previous, rule, now), next, "deterministic deadline");
      strict.equal(nextRecurrenceRunAt(previous, rule, next - 1), next, "earliest deadline");
      strict(nextRecurrenceRunAt(previous, rule, next) > next, "strictly increasing deadlines");
      strict.equal(
        Date.parse(utcDay(next) + "T00:00Z"),
        Math.floor(next / day) * day,
        "UTC midnight",
      );
      if (kind === "month" && timezone === "UTC" && elapsed === 0) {
        const date = new Date(previous);
        const dom = date.getUTCDate();
        date.setUTCMonth(date.getUTCMonth() + 2, 0);
        date.setUTCDate(Math.min(dom, date.getUTCDate()));
        strict.equal(next, date.getTime(), "month end clamps to last day");
      }
    },
  )
    .example(["+010000-01-31T12:00Z", "UTC", "day", 1])
    .example(["0098-01-31T12:00Z", "UTC", "day", 0])
    .example(["2024-01-31T12:00Z", "UTC", "month", 0])
    .example(["2023-01-31T12:00Z", "UTC", "month", 0])
    .example(["2024-03-09T07:30Z", "America/New_York", "sunday", 0])
    .example(["2024-11-02T05:30Z", "America/New_York", "day", 0])
    .check({ testId: "calendar", maxRuns: 300 });
}

// Two one-offs race the alarm. The root can pause, resume or cancel its routine.
// Retirement closes the legacy conversation while leaving the root unaffected.
const openScheduled = async () => {
  const clock = { now: Date.UTC(2026, 0, 1) };
  const storage = new MemoryStorage();
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage([fauxText("Completed")]),
    fauxAssistantMessage([fauxText("Completed")]),
  ]);
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
  const harness = await Harness.open(storage, { models, registry, now: () => clock.now }, context);
  const root = await harness.root(context);
  const child = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  for (const conversation of [root, child]) {
    await conversation.configure({ model: { provider: "faux", modelId: "faux-1" } }, context);
    const id = conversation === root ? "main" : "legacy";
    await conversation.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            conversationId: conversation.id,
            id,
            instruction: id,
            runAt: clock.now + (conversation === root ? 60000 : 120000),
          },
          { ownership: { kind: "conversation" }, background: true },
        ),
      context,
    );
  }
  await drain(harness);
  return { clock, storage, harness, child };
};

type ScheduledAction = { op: "tick" | "pause" | "resume" | "cancel" | "retire" };
type ScheduledSnapshot = {
  wake: number | null;
  first: number | null;
  main: number;
  legacy: number;
  historical: boolean;
  legacyLive: boolean;
};
const schedules = host<
  Awaited<ReturnType<typeof openScheduled>>,
  ScheduledAction,
  string,
  ScheduledSnapshot
>({
  open: openScheduled,
  async act({ clock, harness, child }, { op }) {
    switch (op) {
      case "tick":
        clock.now += 60000;
        harness.resume();
        return op;
      case "pause":
        return (await harness.commit((tx) => pauseInstruction(tx, "main"), context)).kind;
      case "resume":
        return (await harness.commit((tx) => resumeInstruction(tx, "main", clock.now), context))
          .kind;
      case "cancel":
        return (await cancelInstruction(harness, "main", context)).kind;
      case "retire":
        await retireWorkItems(harness, [child.id], context);
        return op;
    }
  },
  settle: ({ harness }) => drain(harness),
  async observe({ storage, harness, child }) {
    const { tasks } = await harness.inspect(context);
    const deadlines = tasks.flatMap(({ record: { state } }) =>
      state.status === "sleeping" && state.until !== undefined ? [state.until] : [],
    );
    const { items } = await storage.scanSubmissions({}, 10, undefined, context);
    return {
      wake: harness.wake().at ?? null,
      first: deadlines.length ? Math.min(...deadlines) : null,
      main: items.filter((s) => s.requestId === "main").length,
      legacy: items.filter((s) => s.requestId === "legacy").length,
      historical:
        (await harness.snapshot(SandboxAssignment, child.id, context))?.historical === true,
      legacyLive: tasks.some(({ record }) => record.conversationId === child.id),
    };
  },
  close: ({ harness }) => harness.close(context),
});

export const scheduledRetirement = test<
  ScheduledAction,
  {
    retired: boolean;
    legacy: number;
    cancelled: boolean;
    main: number;
    ticks: number;
    paused: boolean;
  },
  { schedules: typeof schedules }
>({
  id: "scheduled-retirement",
  maxSteps: 6,
  concurrency: 3,
  hosts: { schedules },
  state: () => ({ retired: false, legacy: 0, cancelled: false, main: -1, ticks: 0, paused: false }),
  choices: () =>
    (["pause", "resume", "cancel", "retire", "tick", "tick"] as const).map((op) =>
      choice<ScheduledAction>({ op }),
    ),
  act(w, a) {
    // Within a round the alarm can win. Freeze submission counts only from the next round.
    const before = w.snapshots.schedules;
    if (a.op === "retire") w.state.retired = true;
    w.state.legacy = before.historical ? before.legacy : -1;
    w.state.main = w.state.cancelled ? before.main : -1;
    if (a.op === "tick") w.state.ticks++;
    if (a.op === "pause") w.state.paused = true;
    w.hosts.schedules.send(a);
  },
  reply(w, sent) {
    if (sent.action.op === "cancel") w.state.cancelled = true;
  },
  check(w) {
    const snap = w.snapshots.schedules;
    assert(snap.wake === snap.first, "earliest-alarm");
    assert(snap.main <= 1 && snap.legacy <= 1, "one-submission");
    assert(!snap.historical || !snap.legacyLive, "retired-tasks-stopped");
    assert(snap.historical === w.state.retired, "retirement-recorded");
    assert(w.state.legacy === -1 || snap.legacy === w.state.legacy, "retired-stays-idle");
    assert(w.state.main === -1 || snap.main === w.state.main, "cancelled-stays-idle");
    if (w.state.ticks >= 1 && !w.state.paused && !w.state.cancelled)
      assert(snap.main === 1, "main-delivered");
    if (w.state.ticks >= 2 && !w.state.retired) assert(snap.legacy === 1, "legacy-delivered");
  },
});
