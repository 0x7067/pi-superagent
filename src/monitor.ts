import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Harness,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type TaskGraph,
  type TaskGraphNode,
  type Tx,
} from "@earendil-works/pi-durable";
import type { SuperagentConfig } from "./github/config.ts";
import type { SpendGate } from "./model-spend.ts";
import { TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { type SubagentRecord, Subagents } from "./subagents.ts";
import {
  itemKey,
  itemName,
  jobKey,
  keyOf,
  type Nudge,
  type NudgeTally,
  type RunInput,
  type WorkItem,
  type WorkItemExtension,
  watchPhase,
  WorkItems,
} from "./workitems.ts";

/** How often the session's supervisor looks at its work, while anything is alive to watch. */
export const MONITOR_INTERVAL_MS = 5 * 60_000;

/** How long the work in hand may show nothing new before the session nudges the worker that holds it. */
export const MONITOR_STALL_MS = 20 * 60_000;

/**
 * How long a nudge's expectation stands: the work should show something new within it. Past it with nothing changed
 * the nudge produced nothing, so a person hears of it once and the item is nudged for this piece of work no more.
 */
export const MONITOR_NUDGE_WINDOW_MS = 30 * 60_000;

/**
 * The phases in which a run is in the worker's hands: its turn, and the steps around it that read or push what the
 * turn did. A run waiting for checks, replying or reporting is not stalled however long it sleeps: it waits for
 * something it named, and the step that owns it looks again.
 */
const WORKING_PHASES: ReadonlySet<string> = new Set(["prepare", "run", "publish", "evidence"]);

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
  /**
   * `.pi/superagent.yml` as the look's caller read it, so one look reads the file once: absent, the look reads it only
   * when something alive needs the rules.
   */
  readonly config?: SuperagentConfig;
  /**
   * The session's model spend. While the provider will not spend, or the day has spent through the ceiling, the look
   * starts no run, sends no nudge and tells nobody anything — every one of those is a turn that cannot work — and the
   * mechanical work it does in code (promoting a delivery, watching a pull request) goes on. A person's own mute
   * stops the work and leaves them what the session tells them, so a nudge waits for it and a report does not.
   */
  readonly spend?: SpendGate;
};

const minutesOf = (elapsed: number): number => Math.max(1, Math.round(elapsed / 60_000));

/** How long a wait reads in a sentence: minutes while a turn's length is in question, hours past two. */
const waitWords = (elapsed: number): string => {
  const minutes = minutesOf(elapsed);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
};

/** What a nudge asks a worker for, as the line a person reads repeats it. */
const NUDGE_ASKED = "a line on where the work stands";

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
const lostReport = (label: string, delivery: boolean, waiting: boolean): string =>
  `${label} ${
    delivery
      ? "stopped while applying the pull request's delivery policy."
      : `stopped before it answered the last request${waiting ? ", so it waits for you" : ""}.`
  }`;

/**
 * What the work of an item shows: the request in hand and when it moved last, what was pushed, where the item stands
 * and its last words. A nudge that reached its worker writes one of these, so the look that follows decides in code
 * whether anything changed, with no model turn.
 */
const progressOf = (item: WorkItem): string =>
  [item.active?.since ?? 0, item.pushedSha ?? "", item.status, item.summary ?? ""].join("|");

/** Every nudge the session's items were sent, and every one of them a change followed inside its window. */
const nudgeTally = (items: readonly WorkItem[]): NudgeTally =>
  items.reduce<NudgeTally>(
    (sum, item) => ({
      sent: sum.sent + (item.nudges?.sent ?? 0),
      changed: sum.changed + (item.nudges?.changed ?? 0),
    }),
    { sent: 0, changed: 0 },
  );

/**
 * What a person hears once when a nudge produced nothing: what the worker was asked, that nothing came back, and how
 * the session's nudges have landed so far. It is one line, and the one place a poor ratio is visible rather than
 * assumed; nudges that brought a change say nothing.
 */
const spentNudgeReport = (
  item: WorkItem,
  nudge: Nudge,
  waited: number,
  tally: NudgeTally,
): string =>
  `[work item ${itemName(item)} "${item.title}"] was asked for ${nudge.asked} ${waitWords(waited)} ago and nothing changed since, so it may need a look; ${tally.changed} of ${tally.sent} nudges this session were followed by a change.`;

/** What a person hears when a subagent will never report: nothing runs it any more. */
const strandedReport = (record: SubagentRecord): string =>
  `[subagent ${record.id} · ${record.label}] stopped: no task runs it and it sent no result, so it will not report again.`;

const isLiveItem = (item: WorkItem): boolean =>
  item.status === "queued" || item.status === "running";

const phaseOf = (node: TaskGraphNode): string =>
  node.state.status !== "sleeping" && "phase" in node.state ? node.state.phase : "";

/** What a look decided about an item's standing nudge, and the one line a person may have heard of it. */
type NudgeDecision = {
  /** The nudge was still waiting in the worker's conversation when the work moved past it: withdraw it. */
  readonly superseded: boolean;
  /** The report sent once when the nudge produced nothing, by the request id it was admitted under. */
  readonly reported?: string;
};

/**
 * Decides the item's standing nudge in code — the work changed inside the window, the nudge is still waiting to be
 * read, or nothing came back — and, when nothing did, tells a person once in one line and marks the nudge spent so
 * that no look asks this item's worker the same thing again. It commits its decision, so a look that repeats, or an
 * instance that restarts, decides it once.
 */
async function decideNudge(
  harness: Harness,
  item: WorkItem,
  nudge: Nudge,
  now: number,
  paused: boolean,
  main: Conversation | undefined,
  context: Context,
): Promise<NudgeDecision> {
  const key = itemKey(item);
  const decision = await harness.commit(async (tx) => {
    const doc = await tx.doc(WorkItems);
    const current = doc.items[key];
    // Another look, or the item's own end, already decided this nudge's outcome.
    if (current?.nudge?.submission !== nudge.submission) return { superseded: false };
    // The worker's conversation took the nudge up, or it still waits in it: a change that happened with the nudge
    // still queued came from the work itself, never from what the nudge asked for.
    const submission = await tx.submission(nudge.submission);
    const read = submission !== undefined && submission.status !== "queued";
    const moved = progressOf(current) !== nudge.saw;
    if (moved) {
      // The work has shown something new: the nudge is over, and it counts only where the worker really read it.
      if (read)
        current.nudges = {
          sent: current.nudges?.sent ?? 0,
          changed: (current.nudges?.changed ?? 0) + 1,
        };
      delete current.nudge;
      return { superseded: !read } satisfies NudgeDecision;
    }
    if (now < nudge.until || nudge.spent === true) return { superseded: false };
    // The window passed with nothing changed: the nudge produced nothing. One person hears it once, with what was
    // asked and what came back; the record stays, spent, so this piece of work is never nudged again.
    const requestId = `${HOST_REQUEST_PREFIX.monitorReport}${key}:nudge:${nudge.at}`;
    const content = spentNudgeReport(
      current,
      nudge,
      now - nudge.at,
      nudgeTally(Object.values(doc.items)),
    );
    const reported =
      main !== undefined &&
      !paused &&
      (await submitOnce(tx, main, content, requestId)) !== undefined;
    current.nudge = { ...nudge, spent: true };
    return { superseded: false, reported: reported ? requestId : undefined };
  }, context);
  // A nudge the work moved past, still waiting in the worker's conversation, is withdrawn rather than answered
  // later: asking again would be a turn spent on something nobody waits for any more.
  if (decision.superseded) {
    await harness.abortSubmission(nudge.submission, context, item.conversationId);
  }
  return decision;
}

/**
 * Sends the item's worker one nudge and records what the item should show by when, in one commit: the worker holds
 * one outstanding nudge, a look that repeats sends nothing under the same request id, and a worker that already has
 * requests waiting spends its next turns on those instead of on another question from the session.
 */
async function sendNudge(
  harness: Harness,
  item: WorkItem,
  since: number,
  elapsed: number,
  now: number,
  context: Context,
): Promise<boolean> {
  const key = itemKey(item);
  const worker = await harness.conversation(item.conversationId, context);
  if (worker === undefined) return false;
  return harness.commit(async (tx) => {
    const doc = await tx.doc(WorkItems);
    const current = doc.items[key];
    // The work moved between the look's snapshot and this commit: that nudge is not sent.
    if (current === undefined || current.active?.since !== since) return false;
    // One nudge stands at a time, and a worker with requests waiting spends its next turns on them.
    if (current.nudge !== undefined || current.pending.length > 0) return false;
    const requestId = `${HOST_REQUEST_PREFIX.monitorNudge}${key}:${since}`;
    const submission = await submitOnce(tx, worker, nudgeFor(item, elapsed), requestId);
    if (submission === undefined) return false;
    current.nudge = {
      submission,
      at: now,
      until: now + MONITOR_NUDGE_WINDOW_MS,
      asked: NUDGE_ASKED,
      saw: progressOf(current),
    };
    current.nudges = {
      sent: (current.nudges?.sent ?? 0) + 1,
      changed: current.nudges?.changed ?? 0,
    };
    return true;
  }, context);
}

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
export async function sayOnce(
  harness: Pick<Harness, "commit">,
  conversation: Conversation | undefined,
  content: string,
  requestId: string,
  context: Context,
): Promise<boolean> {
  if (conversation === undefined) return false;
  return (
    (await harness.commit((tx) => submitOnce(tx, conversation, content, requestId), context)) !==
    undefined
  );
}

/** Admits one input into a conversation, unless that conversation already holds the request. */
async function submitOnce(
  tx: Tx,
  conversation: Conversation,
  content: string,
  requestId: string,
): Promise<SubmissionId | undefined> {
  if ((await tx.submissionByRequest(conversation.id, requestId)) !== undefined) return undefined;
  return conversation.submit(tx, { type: "input", content, whenBusy: "followUp", requestId });
}

/** What a repair found: the items whose run had ended, and what became of each. */
type Repair = {
  /** Every item the look found running with no run task to take its request. */
  ended: ReadonlySet<string>;
  /** Those it gave a new run, which has a request to work on. */
  repaired: readonly string[];
  /** Those left waiting for a person, with the request the ended run never answered. */
  lost: readonly string[];
  /** The request ids of the reports sent, including interrupted requests whose items already resumed. */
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
  fixed: SuperagentConfig | undefined,
  context: Context,
): Promise<Repair> {
  const before = await harness.snapshot(WorkItems, context);
  const config =
    fixed ??
    (Object.values(before?.items ?? {}).some((item) => item.status === "running")
      ? await workItems.currentConfig()
      : undefined);
  const { ended, repaired, stranded } = await harness.commit(async (tx) => {
    const ended = await workItems.restartStalledRuns(tx, now, config);

    // Every item that holds a request nothing runs will never have it taken: whether this look ended its run, or the
    // session's own repair did when it opened or the harness faulted the run before this look.
    const after = await tx.doc(WorkItems);
    const repaired: string[] = [];
    const stranded: Array<{
      key: string;
      job: string;
      since: number;
      delivery: boolean;
      label: string;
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
          label: `[work item ${itemName(item)} "${item.title}"]`,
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
      const content = lostReport(entry.label, entry.delivery, clear);
      const sent =
        main !== undefined && (await submitOnce(tx, main, content, requestId)) !== undefined;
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
 * - a worker whose turn has shown nothing new for too long is nudged once, with what the item should show by when,
 *   and the look that follows decides in code whether it did; a nudge that produced nothing is not repeated, and a
 *   person hears of it once, in one line, with what was asked and what came back;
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
  config: fixed,
  spend,
}: MonitorDeps): Promise<MonitorOutcome> {
  const paused = spend?.spend() !== undefined;
  // A nudge is a worker's model turn: a provider's cap, the day's ceiling and a person's own mute all stop it, so no
  // look asks a worker anything while one stands, and the item's one nudge waits until it clears.
  const mayWork = spend?.work() === undefined;
  const state = await harness.snapshot(WorkItems, context);
  const live = graph();
  const runs = await livePhases(live, harness, TASK_KIND.workItemRun, context);
  const subagentRuns = await livePhases(live, harness, TASK_KIND.subagentRun, context);
  const all = Object.values(state?.items ?? {});
  const items = all.filter(isLiveItem);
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
  // While the session may not spend, a run whose turn was refused is not a request lost: it waits for the pause,
  // which the item's own next look takes up. Repairing it now would start the very turn that cannot work.
  const repair =
    !paused &&
    Object.values(state?.items ?? {}).some(
      (item) => item.status === "running" || item.active !== undefined,
    )
      ? await repairEndedRuns(harness, workItems, main, now, fixed, context)
      : { ended: new Set<string>(), repaired: [], lost: [], told: [] };

  const nudged: string[] = [];
  const told: string[] = [...repair.told];

  // A nudge cannot work while the session may not spend on work, and neither can a report: both are model turns.
  for (const item of mayWork ? all : []) {
    const key = itemKey(item);
    // An item whose run ended is repaired above, and one waiting on a person's hold waits on purpose.
    if (repair.ended.has(key)) continue;
    if ((item.holds?.length ?? 0) > 0) continue;

    // The nudge an earlier look sent: this look decides in code what became of it, and adds nothing to it. It is
    // decided for an item that came to rest too, since what became of the nudge is read from that record.
    const standing = item.nudge;
    if (standing !== undefined) {
      const decided = await decideNudge(harness, item, standing, now, paused, main, context);
      if (decided.reported !== undefined) told.push(decided.reported);
      continue;
    }
    if (!isLiveItem(item)) continue;

    // A worker that already has requests waiting spends its next turns on those: one more question would only join
    // the backlog. A worker that holds its request: its last turn, or the step around it, has shown nothing new.
    const phase = runs.get(key);
    const active = item.active;
    if (active === undefined || phase === undefined || !WORKING_PHASES.has(phase)) continue;
    const elapsed = now - active.since;
    if (elapsed < MONITOR_STALL_MS) continue;
    if (await sendNudge(harness, item, active.since, elapsed, now, context)) nudged.push(key);
  }

  // A queued request nothing promotes, because the run that would have freed the slot never ended.
  if (items.some((item) => item.status === "queued")) {
    const config = fixed ?? (await workItems.currentConfig());
    await harness.commit(async (tx) => {
      await workItems.promote(tx, await tx.doc(WorkItems), config);
    }, context);
  }

  for (const record of paused ? [] : subagents) {
    if (subagentRuns.has(record.id)) continue;
    const requestId = `${HOST_REQUEST_PREFIX.monitorReport}subagent:${record.id}`;
    if (await sayOnce(harness, main, strandedReport(record), requestId, context)) {
      told.push(requestId);
    }
  }

  // Every live task counts, a scheduled instruction waiting for its time among them: it keeps the session awake. A
  // watch asleep between looks at a resting item's pull request does not: its own sleep wakes it, and a healthy state
  // takes no space in the session's look.
  const watching = Object.values(live.tasks).filter(
    ({ kind, state }) => kind === TASK_KIND.workItemRun && watchPhase(state),
  ).length;
  return {
    alive: Object.keys(live.tasks).length - watching + items.length + subagents.length,
    nudged,
    repaired: repair.repaired,
    lost: repair.lost,
    told,
  };
}
