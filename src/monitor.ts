import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Cursor,
  defineDoc,
  type Harness,
  ROOT_CONVERSATION_ID,
  type TaskGraph,
  type TaskGraphNode,
  type Tx,
} from "@earendil-works/pi-durable";
import { TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { type SubagentRecord, Subagents } from "./subagents.ts";
import {
  itemKey,
  itemName,
  jobKey,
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
  /** Work items whose ended run the look replaced with a new one, which has a request to work on, by key. */
  readonly repaired: readonly string[];
  /** Work items the look left to a person, with the request the ended run never answered, by key. */
  readonly lost: readonly string[];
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

/** What a worker hears when its turn has shown nothing new for too long. */
const nudgeFor = (item: WorkItem, elapsed: number): string =>
  [
    `[work item ${itemName(item)} "${item.title}"] Nothing new for ${waitWords(elapsed)}.`,
    "Say in one line where the work stands, then carry on with it; if you cannot continue, end your answer with `BLOCKED: <why>` or `FAILED: <why>`.",
  ].join("\n");

/** The request id of an item's one report that its run ended without answering the request it held. */
const lostReportId = (key: string, since: number): string =>
  `${HOST_REQUEST_PREFIX.monitorReport}${key}:lost:${since}`;

/** What a person hears when a run ended without answering the request it held: one sentence, and they can act. */
const lostReport = (item: WorkItem, delivery: boolean): string =>
  `[work item ${itemName(item)} "${item.title}"] ${
    delivery
      ? "stopped while applying the pull request's delivery policy."
      : "stopped before it answered the last request"
  }`;

/** What a person hears when a worker has held its request for far longer than a turn takes. */
const stalledReport = (item: WorkItem, elapsed: number): string =>
  `[work item ${itemName(item)} "${item.title}"] may be stuck: nothing new for ${waitWords(elapsed)}, so it may need a look.`;

/** What a person hears when a subagent will never report: nothing runs it any more. */
const strandedReport = (record: SubagentRecord): string =>
  `[subagent ${record.id} · ${record.label}] stopped: no task runs it and it sent no result, so it will not report again.`;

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
  return harness.commit((tx) => submitOnce(tx, conversation, content, requestId), context);
}

async function submitOnce(
  tx: Tx,
  conversation: Conversation,
  content: string,
  requestId: string,
): Promise<boolean> {
  if ((await tx.submissionByRequest(conversation.id, requestId)) !== undefined) return false;
  await conversation.submit(tx, { type: "input", content, whenBusy: "followUp", requestId });
  return true;
}

/** The statuses of a run task that has not ended, as the work item extension counts them. */
const LIVE_TASK_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;

/** What a repair found: the items whose run had ended, and what became of each. */
type Repair = {
  /** Every item the look found running with no run task to take its request. */
  ended: ReadonlySet<string>;
  /** Those it gave a new run, which has a request to work on. */
  repaired: readonly string[];
  /** Those left waiting for a person, with the request the ended run never answered. */
  lost: readonly string[];
  /** The request ids of the reports the repair sent, one per item left to a person. */
  told: readonly string[];
};

/**
 * Gives every running item whose run ended without finishing it the run the work item extension gives it — a new run
 * when a request still waits, and otherwise the state it rested in — then tells a person once about each item left
 * holding a request nobody will answer, whoever found it first.
 *
 * The repair is the work item's own, which the session also calls when it opens and when the harness faults a run; a
 * look that finds nothing to repair changes nothing. Each report is admitted atomically with clearing the request the
 * ended run held, so no two looks can start the same run or report one stall twice.
 */
async function repairEndedRuns(
  harness: Harness,
  workItems: WorkItemExtension,
  main: Conversation | undefined,
  now: number,
  context: Context,
): Promise<Repair> {
  const before = await harness.snapshot(WorkItems, context);
  const config = Object.values(before?.items ?? {}).some((item) => item.status === "running")
    ? await workItems.currentConfig()
    : undefined;
  const { ended, repaired, stranded } = await harness.commit(async (tx) => {
    const state = await tx.doc(WorkItems);
    const running = Object.values(state.items).filter((item) => item.status === "running");
    // The live tasks, read here rather than from the session's graph, which a commit just made may not have reached.
    const live = new Set<string>();
    for (const status of LIVE_TASK_STATUSES) {
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanTasks({ kind: TASK_KIND.workItemRun, status }, 100, cursor);
        for (const task of page.items) live.add(keyOf(task.input as RunInput));
        cursor = page.next;
      } while (cursor !== undefined);
    }
    const ended = new Set(
      running.filter((item) => !live.has(itemKey(item))).map((item) => itemKey(item)),
    );
    if (ended.size > 0) await workItems.restartStalledRuns(tx, now, config);

    // Every item that holds a request nothing runs will never have it taken: whether this look ended its run, or the
    // session's own repair did when it opened or the harness faulted the run before this look.
    const after = await tx.doc(WorkItems);
    const repaired: string[] = [];
    const stranded: Array<{
      key: string;
      job: string;
      since: number;
      delivery: boolean;
      content: string;
    }> = [];
    for (const item of Object.values(after.items)) {
      const key = itemKey(item);
      if (item.status === "queued" || item.status === "running") {
        // A request still waits, and the item has a run: nothing waits for a person.
        if (ended.has(key)) repaired.push(key);
        continue;
      }
      if (item.active !== undefined)
        stranded.push({
          key,
          job: jobKey(item.active.job),
          since: item.active.since,
          delivery: item.active.job.delivery === true,
          content: lostReport(item, item.active.job.delivery === true),
        });
    }
    return { ended, repaired, stranded };
  }, context);
  const lost: string[] = [];
  const told: string[] = [];
  for (const entry of stranded) {
    const report = await harness.commit(async (tx) => {
      const item = (await tx.doc(WorkItems)).items[entry.key];
      const request = item?.active;
      // A follow-up may have arrived after repair. Report the old request without touching the new one.
      const clear =
        item !== undefined &&
        !isLiveItem(item) &&
        request?.since === entry.since &&
        jobKey(request.job) === entry.job;
      const requestId = lostReportId(entry.key, entry.since);
      const content = entry.delivery
        ? entry.content
        : clear
          ? `${entry.content}, so it waits for you.`
          : `${entry.content}.`;
      const sent = main !== undefined && (await submitOnce(tx, main, content, requestId));
      if (clear) delete item.active;
      return { cleared: clear, sent, requestId };
    }, context);
    if (report.cleared) lost.push(entry.key);
    if (report.sent) told.push(report.requestId);
  }
  return { ended, repaired, lost, told };
}

/**
 * One regular look at everything alive in the session, acting only as the session's rules already allow:
 *
 * - a request nobody picked up, or a run that ended without finishing it, has its run started again where a request
 *   still waits, and a person hears once about one left waiting for them;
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

  // An item running with no run task will never have its request taken: its run ended without finishing it. A session
  // whose items all rest has nothing to read there.
  const repair = Object.values(state?.items ?? {}).some(
    (item) => item.status === "running" || item.active !== undefined,
  )
    ? await repairEndedRuns(harness, workItems, main, now, context)
    : { ended: new Set<string>(), repaired: [], lost: [], told: [] };

  const nudged: string[] = [];
  const told: string[] = [...repair.told];

  for (const item of items) {
    const key = itemKey(item);
    const phase = runs.get(key);
    // An item whose run ended is repaired above, and one waiting on a person's hold waits on purpose.
    if (repair.ended.has(key)) continue;
    if ((item.holds?.length ?? 0) > 0) continue;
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
    const config = await workItems.currentConfig();
    await harness.commit(async (tx) => {
      await workItems.promote(tx, await tx.doc(WorkItems), config);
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
    repaired: repair.repaired,
    lost: repair.lost,
    told,
  };
}
