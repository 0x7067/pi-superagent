import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  defineDoc,
  type Harness,
  ROOT_CONVERSATION_ID,
  type TaskGraph,
  type TaskGraphNode,
} from "@earendil-works/pi-durable";
import { TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { type SubagentRecord, Subagents } from "./subagents.ts";
import {
  itemKey,
  itemName,
  keyOf,
  type RunInput,
  type WorkItem,
  type WorkItemExtension,
  WorkItems,
} from "./workitems.ts";

/** How often the session looks at its own work, while anything is alive. */
export const MONITOR_INTERVAL_MS = 5 * 60_000;

/** How long the work in hand may show nothing new before the session nudges the worker that holds it. */
export const MONITOR_STALL_MS = 20 * 60_000;

/** How long it may go on before a person hears of it, once. */
export const MONITOR_REPORT_MS = 60 * 60_000;

/** How many times the session starts a run that died again before it stops trying and waits for a person. */
export const MONITOR_MAX_REVIVALS = 2;

/**
 * The phases in which a run is in the worker's hands: its turn, and the steps around it that read or push what the
 * turn did. A run waiting for checks, replying or reporting is not stalled however long it sleeps: it waits for
 * something it named, and the step that owns it looks again.
 */
const WORKING_PHASES: ReadonlySet<string> = new Set(["prepare", "run", "publish", "evidence"]);

/**
 * When the session next looks at its own work. Kept in storage, so a restart keeps the cadence: a reopened instance
 * looks when the alarm it left says so, rather than a whole interval later. Absent while nothing is alive to watch.
 */
export const SessionWatch = defineDoc<{ nextLookAt?: number }>({
  kind: "app.session-watch",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** When the session looks next, as the instance before it left it. */
export async function readWatch(harness: Harness, context: Context): Promise<number | undefined> {
  return (await harness.snapshot(SessionWatch, context))?.nextLookAt;
}

/** Remembers when the session looks next, so the alarm and a restart both keep the cadence. */
export async function writeWatch(
  harness: Harness,
  nextLookAt: number | undefined,
  context: Context,
): Promise<void> {
  await harness.commit(async (tx) => {
    const watch = await tx.doc(SessionWatch);
    if (nextLookAt === undefined) delete watch.nextLookAt;
    else watch.nextLookAt = nextLookAt;
  }, context);
}

/** The instant of the next look: one interval on, or none while the session found nothing alive. */
export const nextLookAfter = (alive: number, now: number): number | undefined =>
  alive > 0 ? now + MONITOR_INTERVAL_MS : undefined;

/**
 * What one look found and did. Every judgement is made from state the session already stores — the work items, the
 * live tasks, the timestamp a run writes as it moves, the pending requests, a subagent's record — and every action is
 * delivered once under a request id built from that state, so a look that repeats changes nothing.
 */
export type MonitorOutcome = {
  /** Pieces of live work the look found: live tasks, work items and subagents. Zero means nothing is alive. */
  readonly alive: number;
  /** Work items whose worker this look nudged, by key. */
  readonly nudged: readonly string[];
  /** Work items whose dead run this look started again, by key. */
  readonly revived: readonly string[];
  /** Work items this look stopped repairing and left to a person, by key. */
  readonly stalled: readonly string[];
  /** What this look told the main conversation, by the request id each report is delivered once under. */
  readonly told: readonly string[];
};

export type MonitorDeps = {
  readonly harness: Harness;
  readonly workItems: WorkItemExtension;
  /** The session's live tasks, as it already watches them. */
  readonly graph: () => TaskGraph;
  /** This look's instant, on the clock the work's own timestamps were written with. */
  readonly now: number;
  readonly context: Context;
};

const minutesOf = (elapsed: number): number => Math.max(1, Math.round(elapsed / 60_000));

/** How long a wait reads in a sentence: minutes while a turn's length is in question, hours past two. */
const waitWords = (elapsed: number): string => {
  const minutes = minutesOf(elapsed);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
};

/** `time` or `times`, so a count of one reads as one. */
const times = (count: number): string => (count === 1 ? "time" : "times");

/** What a worker hears when its turn has shown nothing new for too long. */
const nudgeFor = (item: WorkItem, elapsed: number): string =>
  [
    `[work item ${itemName(item)} "${item.title}"] Nothing new for ${waitWords(elapsed)}.`,
    "Say in one line where the work stands, then carry on with it; if you cannot continue, end your answer with `BLOCKED: <why>` or `FAILED: <why>`.",
  ].join("\n");

/** The request id of an item's one report that the session stopped repairing it. */
const stoppedReportId = (key: string): string =>
  `${HOST_REQUEST_PREFIX.monitorReport}${key}:stopped`;

/** What a person hears when an item's run died once too often: one sentence, and they can act. */
const stuckReport = (item: WorkItem, tries: number): string =>
  `[work item ${itemName(item)} "${item.title}"] stopped: its run died ${tries} ${times(tries)} without finishing, so it waits for you.`;

/** What a person hears when a worker has held its request for far longer than a turn takes. */
const stalledReport = (item: WorkItem, elapsed: number): string =>
  `[work item ${itemName(item)} "${item.title}"] may be stuck: nothing new for ${waitWords(elapsed)}, so it may need a look.`;

/** What a person hears when a subagent will never report: nothing runs it any more. */
const strandedReport = (record: SubagentRecord): string =>
  `[subagent ${record.id} · ${record.label}] stopped: no task runs it and it sent no result, so it will not report again.`;

/** Why an item the session gave up on waits for a person, as the item stores it. */
const stoppedAfter = (tries: number): string =>
  `its run died ${tries} ${times(tries)} without finishing`;

const isLiveItem = (item: WorkItem): boolean =>
  item.status === "queued" || item.status === "running";

const phaseOf = (node: TaskGraphNode): string => ("phase" in node.state ? node.state.phase : "");

/**
 * The live task of each piece of the engine's work, by the id it works on: a work item's key, or a subagent's id.
 * The graph holds only live tasks and a task's input never changes, so this reads no finished work.
 */
async function livePhases(
  graph: TaskGraph,
  harness: Pick<Harness, "getTask">,
  kind: string,
  context: Context,
): Promise<Map<string, string>> {
  const phases = new Map<string, string>();
  for (const node of Object.values(graph.tasks)) {
    if (node.kind !== kind) continue;
    const input = (await harness.getTask(node.id, context))?.input;
    const key =
      kind === TASK_KIND.workItemRun
        ? keyOf(input as RunInput)
        : typeof input === "object" && input !== null && "id" in input
          ? String(input.id)
          : undefined;
    if (key !== undefined) phases.set(key, phaseOf(node));
  }
  return phases;
}

/**
 * Says one thing in a conversation, unless it was said already: a request id the conversation holds is not submitted
 * again, so a look that repeats costs nothing and a person or a worker hears of one stall once.
 */
async function sayOnce(
  harness: Pick<Harness, "commit">,
  conversation: Conversation | undefined,
  content: string,
  requestId: string,
  context: Context,
): Promise<boolean> {
  if (conversation === undefined) return false;
  return harness.commit(async (tx) => {
    if ((await tx.submissionByRequest(conversation.id, requestId)) !== undefined) return false;
    await conversation.submit(tx, { type: "input", content, whenBusy: "followUp", requestId });
    return true;
  }, context);
}

/**
 * Starts the run of an item whose task died, with the request it held back at the front of its queue, or stops after
 * `MONITOR_MAX_REVIVALS` tries and tells a person once. Judged and acted in one commit, so a repeated look cannot
 * start the same run twice.
 */
async function restart(
  harness: Harness,
  workItems: WorkItemExtension,
  main: Conversation | undefined,
  item: WorkItem,
  context: Context,
): Promise<"revived" | "stalled" | "nothing"> {
  const key = itemKey(item);
  return harness.commit(async (tx) => {
    const state = await tx.doc(WorkItems);
    const current = state.items[key];
    if (current === undefined || current.status !== "running") return "nothing";
    // Unfinished work returns to a worker: the request the dead run held waits again, ahead of the others.
    const request = current.active?.job;
    delete current.active;
    if (request !== undefined) current.pending.unshift(request);
    const tries = current.revived ?? 0;
    if (tries >= MONITOR_MAX_REVIVALS || current.pending.length === 0) {
      // Nothing the session can do moves it: it waits for a person, held as a worker that gave up leaves it.
      current.status = "needs-human";
      current.held = true;
      current.error = stoppedAfter(tries + 1);
      if (main !== undefined) {
        await main.submit(tx, {
          type: "input",
          content: stuckReport(current, tries + 1),
          whenBusy: "followUp",
          requestId: stoppedReportId(key),
        });
      }
      await workItems.promote(tx, state);
      return "stalled";
    }
    current.revived = tries + 1;
    current.status = "queued";
    await workItems.promote(tx, state);
    return "revived";
  }, context);
}

/**
 * One regular look at everything alive in the session, acting only as the session's rules already allow:
 *
 * - a request nobody picked up, or a run that died, has its run started again, and the item waits for a person once
 *   the session's restarts are spent;
 * - a worker whose turn has shown nothing new for too long is nudged, and a person hears of it once when it has gone
 *   on far longer than a turn takes;
 * - a subagent nothing runs any more is reported, since it will never report itself.
 *
 * A healthy item costs nothing: it is not nudged, not restarted and not mentioned.
 */
export async function lookAtSession({
  harness,
  workItems,
  graph,
  now,
  context,
}: MonitorDeps): Promise<MonitorOutcome> {
  const state = await harness.snapshot(WorkItems, context);
  const live = graph();
  const runs = await livePhases(live, harness, TASK_KIND.workItemRun, context);
  const subagentRuns = await livePhases(live, harness, TASK_KIND.subagentRun, context);
  const items = Object.values(state?.items ?? {}).filter(isLiveItem);
  // A session that has not held its main conversation yet has no subagents and nobody to tell.
  const root = await harness.commit((tx) => tx.conversation(ROOT_CONVERSATION_ID), context);
  const registry =
    root === undefined
      ? undefined
      : await harness.snapshot(Subagents, ROOT_CONVERSATION_ID, context);
  const subagents = Object.values(registry?.agents ?? {}).filter(
    (record) => record.state === "queued" || record.state === "running",
  );
  const main =
    root === undefined ? undefined : await harness.conversation(ROOT_CONVERSATION_ID, context);

  const nudged: string[] = [];
  const revived: string[] = [];
  const stalled: string[] = [];
  const told: string[] = [];

  for (const item of items) {
    const key = itemKey(item);
    const phase = runs.get(key);
    if (item.status === "running" && phase === undefined) {
      // Nothing runs it, so nothing will take its request: the run died. Start it again, or leave it to a person.
      const outcome = await restart(harness, workItems, main, item, context);
      if (outcome === "revived") revived.push(key);
      if (outcome === "stalled") {
        stalled.push(key);
        told.push(stoppedReportId(key));
      }
      continue;
    }
    // A worker that holds its request: its last turn, or the step around it, has shown nothing new for too long.
    const active = item.active;
    if (active === undefined || phase === undefined || !WORKING_PHASES.has(phase)) continue;
    const elapsed = now - active.since;
    if (elapsed < MONITOR_STALL_MS) continue;
    // What the nudge and the report are known by: this piece of work, as the run itself stamped it. Any move of the
    // work — another request, another turn — writes a new instant, so the same stall is never nudged twice.
    const found = `${key}:${active.since}`;
    const worker = await harness.conversation(item.conversationId, context);
    if (
      await sayOnce(
        harness,
        worker,
        nudgeFor(item, elapsed),
        `${HOST_REQUEST_PREFIX.monitorNudge}${found}`,
        context,
      )
    ) {
      nudged.push(key);
    }
    if (elapsed >= MONITOR_REPORT_MS) {
      const requestId = `${HOST_REQUEST_PREFIX.monitorReport}${found}`;
      if (await sayOnce(harness, main, stalledReport(item, elapsed), requestId, context)) {
        told.push(requestId);
      }
    }
  }

  // A queued request nothing promotes, because the run that would have freed the slot never ended.
  if (items.some((item) => item.status === "queued")) {
    await harness.commit(async (tx) => {
      await workItems.promote(tx, await tx.doc(WorkItems));
    }, context);
  }

  for (const record of subagents) {
    if (subagentRuns.has(record.id)) continue;
    const requestId = `${HOST_REQUEST_PREFIX.monitorReport}subagent:${record.id}`;
    if (await sayOnce(harness, main, strandedReport(record), requestId, context)) {
      told.push(requestId);
    }
  }

  // Every live task counts, a scheduled instruction waiting for its time among them: it keeps the session awake.
  return {
    alive: Object.keys(live.tasks).length + items.length + subagents.length,
    nudged,
    revived,
    stalled,
    told,
  };
}
