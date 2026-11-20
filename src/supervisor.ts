import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Task,
  type Tx,
} from "@earendil-works/pi-durable";
import type { GitHubPort, PullRequest } from "./github/client.ts";
import type { SuperagentConfig } from "./github/config.ts";
import { sameCommit, type GhRunner } from "./github/gh.ts";
import { deployStanding } from "./github/state.ts";
import { lookAtSession, MONITOR_INTERVAL_MS, type MonitorOutcome, sayOnce } from "./monitor.ts";
import type { SpendGate } from "./model-spend.ts";
import { TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import {
  cadenceWords,
  type EndedDelivery,
  endedDeliveries,
  type LiveDelivery,
  liveDeliveries,
  type ScheduledInstruction,
  stopDelivery,
} from "./schedule.ts";
import type { SandboxProvider } from "./sandbox/port.ts";
import { Subagents } from "./subagents.ts";
import {
  checkFailed,
  checkPending,
  closeWorkItem,
  finishInterruptedCloses,
  itemKey,
  itemName,
  moveWorkStatus,
  type Job,
  MAX_AUTO_ROUNDS,
  mergeRule,
  type WorkItem,
  type WorkItemExtension,
  WorkItems,
} from "./workitems.ts";

/**
 * How often the supervisor looks: the cadence the session's monitor kept. It is the session's own, a default rather
 * than a setting, and it runs whether or not anything is watched — the look is what keeps the session's heartbeat
 * armed, and a session that watches nothing must never look healthy.
 */
export const SUPERVISOR_INTERVAL_MS = MONITOR_INTERVAL_MS;

/** How many ended deliveries one look reads: enough for the chains a session's cadence produces between two looks. */
const ENDED_CHAINS_SCAN = 20;

/**
 * How long a merge may go undeployed before the supervisor speaks of it. The look runs every
 * `SUPERVISOR_INTERVAL_MS`, so a merged build that never reaches production is named between 15 and 20 minutes after
 * the merge was first seen, and once per build and deployed version. Production's own commit has to answer, and to be
 * older than the merge, before a person is told anything: a build on top of the merge is the deploy that landed.
 */
export const SUPERVISOR_DEPLOY_GRACE_MS = 15 * 60_000;

/** How long a check may stand red on a resting item before its worker hears of it once. */
export const SUPERVISOR_CHECK_GRACE_MS = 10 * 60_000;

/**
 * What the supervisor did about one condition, and the state it did it about: a look that finds the same state again
 * does nothing, and a restart reads this record instead of acting a second time.
 */
export type SupervisorCondition = {
  /** The condition's own state, such as the head commit a check failed on. */
  signature: string;
  /** When this state was first seen, in Unix milliseconds. */
  at: number;
  /** What was done about it: absent while the supervisor is still waiting for its grace period. */
  did?: string;
};

/**
 * The session's record of its supervision: every condition it acted on, and the merged commits it has confirmed as the
 * deployed build. It lives in session storage, so an evicted instance resumes with the same record and wakes nobody
 * twice for one condition.
 */
export const Supervision = defineDoc<{
  conditions: Record<string, SupervisorCondition>;
  /**
   * Commits observed serving in production — a merge's own commit, or one production's build contains — newest last,
   * so a merged item's watch ends once its merge deployed.
   */
  deployed: string[];
}>({
  kind: "app.supervision",
  version: 1,
  scope: "session",
  initial: () => ({ conditions: {}, deployed: [] }),
  checkpointWhen: () => false,
});

/** How many confirmed commits the record keeps: enough for the merges a session lives through. */
const DEPLOYED_KEPT = 20;

type SupervisorState = { phase: "wait"; until?: number } | { phase: "look"; until?: number };

/**
 * What one supervisor task keeps as its own: how often it looks. It is stored with the task, so a restart resumes the
 * cadence the session started it with.
 */
export type SupervisorInput = { everyMs?: number };

export type SupervisorDeps = {
  readonly workItems: WorkItemExtension;
  /** The session's GitHub side; absent where it has none, and then no pull request is read. */
  readonly github?: GitHubPort | (() => GitHubPort | undefined);
  /**
   * The session's one gh runner, which the deploy watch reads through — the same seam the `deploy_state` tool uses,
   * so the alarm and the tool can never disagree. Absent where GitHub is not configured; the watch then claims
   * nothing.
   */
  readonly gh?: GhRunner;
  /** `owner/name` of the repository this session serves, which the deploy watch's comparison is read against. */
  readonly repo?: string;
  /** The commit the deployed Worker runs now; "" when its build carries no tag. */
  readonly deployedVersion: () => string;
  /** Where a work item's sandbox is released: an interrupted close is finished by the look, as the monitor did. */
  readonly sandboxes?: SandboxProvider;
  /** The session's Harness; the task reads it here because only the session opens one. */
  readonly harness?: () => Harness | undefined;
  /**
   * The session's model spend. A look that finds the session may not spend does everything it does in code — reading
   * pull requests, closing a merged one, cancelling a duplicate, correcting a record, merging a ready head — and
   * nothing that would start a model turn: no hand-back, no report and no delivery decision, each of which waits for
   * the look that finds the session may spend again.
   */
  readonly spend?: SpendGate;
  /** How often a look runs. */
  readonly intervalMs?: number;
};

/** What one look found and did: what it watched, what it did without a model, and what it woke a model for. */
export type SupervisionOutcome = {
  /** Pieces of work watched: items that wait on a pull request, a deploy or a decision, and scheduled instructions. */
  readonly watched: number;
  /** What it did in code, one plain phrase each, in the order it did it. */
  readonly acted: readonly string[];
  /** The conditions that woke a model, by the request id each submission is made once under. */
  readonly woke: readonly string[];
};

const isLiveItem = (item: WorkItem): boolean =>
  item.status === "queued" || item.status === "running" || item.closing !== undefined;

const isEnded = (item: WorkItem): boolean => item.status === "closed" || item.stopped === true;

const isHolding = (item: WorkItem): boolean => item.held === true || (item.holds?.length ?? 0) > 0;

const pullNumberOf = (item: WorkItem): number | undefined => {
  const found = /\/pull\/(\d+)$/.exec(item.prUrl ?? "")?.[1];
  return found === undefined ? undefined : Number(found);
};

/**
 * Whether the supervisor watches this item: it is running or queued, its pull request waits for a merge or a decision,
 * or its merge is not the deployed build yet. A merge, a close, a drop or a person's stop ends its part of the watch.
 */
export const isWatched = (item: WorkItem, deployed: readonly string[]): boolean => {
  if (item.transcriptDeleted === true || item.stopped === true) return false;
  if (isLiveItem(item)) return true;
  if (item.mergedSha !== undefined && !deployed.some((sha) => sameCommit(sha, item.mergedSha!)))
    return true;
  if (item.merged === true || item.status === "closed") return false;
  return item.prUrl !== undefined;
};

/** What a condition is known by, so the same state never acts twice and a changed one does. */
const READY_CHECKS = new Set(["success", "neutral", "skipped"]);

/** Whether every check that ran passed: nothing pending, nothing failed, and some check at all. */
const isGreen = (pull: PullRequest): boolean =>
  pull.checks.length > 0 &&
  pull.checks.every((check) => READY_CHECKS.has(check.result)) &&
  pull.checks.every((check) => !checkPending(check.result));

/** The failing checks of a pull request's head. */
const failingChecks = (pull: PullRequest): PullRequest["checks"] =>
  pull.checks.filter((check) => checkFailed(check.result));

/** The checks still running, whose result says nothing yet. */
const runningChecks = (pull: PullRequest): PullRequest["checks"] =>
  pull.checks.filter((check) => checkPending(check.result));

const minutes = (elapsed: number): number => Math.max(1, Math.round(elapsed / 60_000));

const head = (sha: string): string => sha.slice(0, 7);

/** What a worker hears when its pull request conflicts with the branch it is based on. */
const conflictRequest = (item: WorkItem): string =>
  [
    `The pull request ${item.prUrl} conflicts with ${item.baseBranch}.`,
    `Fetch it, update the branch onto origin/${item.baseBranch}, resolve what conflicts, and push again. Say in one line what you resolved.`,
  ].join("\n");

/** What a worker hears when its resting pull request's checks failed: one condition, with the checks that failed. */
const checksHandback = (item: WorkItem, pull: PullRequest): string =>
  [
    `[work item ${itemName(item)} "${item.title}"] checks failed on ${item.prUrl} at ${head(pull.head)}.`,
    ...failingChecks(pull).map(
      (check) =>
        `- ${check.name}: ${check.result}${check.detail === undefined ? "" : ` — ${check.detail}`}`,
    ),
    "Read the failing check, fix the cause and push again, so it runs on the new head.",
  ].join("\n");

/**
 * What a person hears when production serves an older commit than a merge: the deploy did not land, or it was rolled
 * back. It names the item, both commits, and which of the two is older, so a person can tell at a glance whether the
 * deploy to check is theirs.
 */
const deployReport = (item: WorkItem, sha: string, deployed: string, waited: number): string =>
  `[work item ${itemName(item)} "${item.title}"] merged as ${head(sha)}, but ${minutes(waited)} minutes later the deployed build is ${head(deployed)}, which is older than the merge and does not contain it: the deploy did not land, or it was rolled back. ${item.prUrl ?? ""}`.trim();

/**
 * What a person hears when a merge the session reported as undeployed is in the build serving now: the report they read
 * is out of date, and the deploy they were sent to check is fine.
 */
const deployCorrection = (item: WorkItem, sha: string, deployed: string): string =>
  `[work item ${itemName(item)} "${item.title}"] the deployed build ${head(deployed)} contains its merge ${head(sha)}: that deploy has landed, so the earlier report that it did not land no longer stands. ${item.prUrl ?? ""}`.trim();

/** What a person hears when a conflicted pull request has no worker that may update it. */
const conflictReport = (item: WorkItem): string =>
  `[work item ${itemName(item)} "${item.title}"] its pull request ${item.prUrl} conflicts with ${item.baseBranch}, and its worker is ${item.stopped === true ? "stopped" : "held"}, so it needs a person.`;

/** The lines with which a worker ends a turn it could not finish, or says a person must act. */
const ENDED_LINE = /^[\s*_]*(BLOCKED|FAILED|UNVERIFIED)\b/i;

/** A summary that still reports a wait which no longer stands. */
const WAIT_LINE = /\b(waits? for you|waiting for (a person|you)|on hold|hold stands|paused)\b/i;

/**
 * Whether the item's own record still reports a failure or a hold it no longer has: it ended, no hold stands, and what
 * it says is a give-up line, a wait or a stored error. The summary a person reads then contradicts the item.
 */
export const staleRecord = (item: WorkItem): boolean => {
  if (!isEnded(item) || (item.holds?.length ?? 0) > 0) return false;
  const summary = item.summary ?? "";
  return (
    item.error !== undefined ||
    item.held === true ||
    ENDED_LINE.test(summary) ||
    WAIT_LINE.test(summary)
  );
};

/** Where the item ended, as its summary says it after a correction: one statement of the present. */
const endedSummary = (item: WorkItem): string => {
  if (item.stopped === true) return "Dropped by a person.";
  if (item.merged === true) return `Merged${item.prUrl === undefined ? "." : `: ${item.prUrl}`}`;
  return `Closed${item.closedBecause === undefined ? "." : `: ${item.closedBecause}`}`;
};

/**
 * Whether a scheduled instruction asks a model turn to look at the session's own work: it names the `work_items` tool
 * and the pull requests those items opened. The supervisor reads both in code, so such an instruction is the cost it
 * removes — refused when it is scheduled, and cancelled when it already waits.
 */
export const supervisesByTurn = (instruction: string): boolean =>
  /work_items/i.test(instruction) && /\b(pr|prs|pull request|pull requests)\b/i.test(instruction);

/**
 * The same job, as two instructions describe it: the same words, in the same conversation, and the same time. A
 * recurring instruction's time is its cadence in its timezone; a one-off's is its own deadline, so two reminders
 * with the same words at different hours are two jobs, and both wait. A chain's own next occurrence is a job of its
 * own: it does what the instruction it follows does, and cancelling it as a duplicate would stop the chain.
 */
const jobOf = (instruction: ScheduledInstruction): string => {
  const words = instruction.instruction.trim().replace(/\s+/g, " ").toLowerCase();
  const { recurrence } = instruction;
  const when =
    recurrence === undefined
      ? `once at ${instruction.runAt}`
      : `${cadenceWords(recurrence)} ${recurrence.timezone}`;
  const chain = instruction.from === undefined ? "" : `:follows ${instruction.from}`;
  return `${instruction.conversationId}:${words}:${when}${chain}`;
};

/**
 * What each condition is known by: its state, when that state was first seen, and what was done about it. One look
 * reads the record an earlier look left, so nothing it already did is done again after a restart.
 */
class Conditions {
  readonly #previous: Readonly<Record<string, SupervisorCondition>>;
  readonly #next: Record<string, SupervisorCondition>;
  readonly #seen = new Set<string>();

  constructor(previous: Readonly<Record<string, SupervisorCondition>>) {
    this.#previous = previous;
    this.#next = { ...previous };
  }

  /** Marks this state of the condition as present now, and answers when it was first seen: now, when it changed. */
  seen(id: string, signature: string, now: number): number {
    this.#seen.add(id);
    const found = this.#previous[id];
    if (found?.signature === signature) return found.at;
    this.#next[id] = { signature, at: now };
    return now;
  }

  /** Whether this state was already dealt with: after it, a look that repeats does nothing. */
  handled(id: string, signature: string): boolean {
    const found = this.#previous[id];
    return found?.signature === signature && found.did !== undefined;
  }

  /** Retains an unresolved condition when this look could not check it. */
  keep(id: string): void {
    this.#seen.add(id);
  }

  /** Records what was done about this state, so no later look or restart repeats it. */
  acted(id: string, signature: string, at: number, did: string): void {
    this.#seen.add(id);
    this.#next[id] = { signature, at, did };
  }

  /** What to store: only what this look saw, so a condition that cleared and came back acts again. */
  store(): Record<string, SupervisorCondition> | undefined {
    const kept = Object.fromEntries(
      Object.entries(this.#next).filter(([id]) => this.#seen.has(id)),
    );
    return JSON.stringify(kept) === JSON.stringify(this.#previous) ? undefined : kept;
  }
}

/** Reads a pull request: `undefined` when GitHub cannot answer this look, which the next one asks again. */
async function readPull(github: GitHubPort, number: number): Promise<PullRequest | undefined> {
  try {
    return (await github.pullRequest(number)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The sentences one look adds to what it did, for the phases that ran before it. */
function recorded(look: MonitorOutcome, items: readonly WorkItem[]) {
  const labelOf = (key: string): string => {
    const item = items.find((candidate) => itemKey(candidate) === key);
    return item === undefined ? key : itemName(item);
  };
  return {
    acted: [
      ...look.repaired.map((key) => `restarted the run of ${labelOf(key)}`),
      ...look.nudged.map((key) => `nudged ${labelOf(key)}`),
    ],
    woke: [...look.told],
  };
}
/** The statuses a supervisor task has before it ends. */
const SUPERVISOR_STATUSES = ["pending", "running", "sleeping", "waiting", "completing"] as const;

/**
 * What a person hears when a scheduled instruction's chain stopped without a person having cancelled it: its delivery
 * failed or a deploy orphaned it, so nothing of it is scheduled any more. One sentence, naming the instruction and why.
 */
export const stoppedChainReport = (
  instruction: ScheduledInstruction,
  ended: EndedDelivery,
): string => {
  const why =
    ended.outcome === "aborted"
      ? "it was cancelled"
      : ended.outcome === "orphaned"
        ? "the deploy that runs it no longer carries its kind of task"
        : `its delivery failed${ended.reason === undefined ? "" : `: ${ended.reason}`}`;
  return `[scheduled instruction ${instruction.id}] ${JSON.stringify(instruction.instruction)} stopped: ${why}, so nothing more is scheduled for it. Schedule it again if it should keep running.`;
};

/**
 * What a person hears when the session itself stopped a scheduled instruction's chain — a duplicate, or one that asks
 * a turn to do what the session does in code: one sentence, naming the instruction and why, so nothing lapses silently.
 */
export const cancelledChainReport = (instruction: ScheduledInstruction, why: string): string =>
  `[scheduled instruction ${instruction.id}] ${JSON.stringify(instruction.instruction)} stopped: ${why}, so nothing more is scheduled for it. Schedule it again as what you meant instead.`;

/** What a person hears when the session cannot arm its next look: one sentence, so it never looks healthy. */
export const stoppedWatchingReport = (reason: string): string =>
  `I have stopped watching: nothing is armed to look at this session's work, and arming it failed (${reason}).`;

/** The request that hands a conflicted branch back to its worker, known by the head it was found on. */
const conflictJob = (item: WorkItem, pull: PullRequest): Job => ({
  id: `supervisor-conflict-${head(pull.head)}`,
  author: item.mergeAccount ?? "",
  auto: true,
  request: conflictRequest(item),
});

/**
 * One look at the session's work, done in code and without a model turn: the look the monitor already made at its live
 * work, then what only the stored items and their pull requests can say —
 *
 * - a recurring instruction that asks a turn to look at this work, and two instructions that would do the same thing,
 *   are cancelled;
 * - a branch that conflicts with its base goes back to its worker as its next step, and a held or stopped one wakes a
 *   person once;
 * - a check that stayed red on a resting item hands back to its worker once per head;
 * - a ready, proven pull request under `merge: auto` gets the delivery its item takes, once per head;
 * - a merge production has not taken — the build serving now is readable and older than the merge, after
 *   `SUPERVISOR_DEPLOY_GRACE_MS` — wakes a person once per build and deployed version, and a merge that build
 *   contains retracts an earlier report of it in one line;
 * - an ended item whose own record still reports a failure, a wait or a hold it no longer has is corrected;
 * - a recurring instruction whose delivery ended failed or orphaned without carrying the chain on wakes a person once,
 *   saying which instruction stopped and why.
 *
 * Everything it did is recorded in `Supervision`, so a look that repeats — or an instance that restarts — acts
 * nothing twice. A healthy session costs nothing: no action, no wake and no store. The look itself is the heartbeat
 * that keeps the session's next look armed, so it runs whether or not anything is watched.
 */
export async function superviseSession(
  deps: SupervisorDeps,
  harness: Harness,
  now: number,
  context: Context,
): Promise<SupervisionOutcome> {
  const paused = deps.spend?.spend() !== undefined;
  const state = await harness.snapshot(WorkItems, context);
  const record = (await harness.snapshot(Supervision, context)) ?? { conditions: {}, deployed: [] };
  const items = Object.values(state?.items ?? {});
  const github = typeof deps.github === "function" ? deps.github() : deps.github;
  // The per-item task owns repair and delivery of a resting PR while it is alive. The supervisor still watches
  // everything else, including a merged item's deployment and a PR whose work watch has stopped.
  const watched = new Set<string>();
  const owned = items.filter(
    (item) => item.status === "done" && item.watchTask !== undefined && !isHolding(item),
  );
  if (owned.length > 0) {
    await harness.commit(async (tx) => {
      for (const item of owned) {
        const task = await tx.task(item.watchTask!);
        if (task !== undefined && task.state.status !== "terminal" && !task.abortRequested)
          watched.add(itemKey(item));
      }
    }, context);
  }
  const pullItems =
    github === undefined
      ? []
      : items.filter(
          (item) =>
            !watched.has(itemKey(item)) &&
            isWatched(item, record.deployed) &&
            pullNumberOf(item) !== undefined,
        );
  // The file decides which merge rule and which limit apply: read once for this look, and only when something alive or
  // a pull request needs it.
  const config =
    pullItems.length > 0 || items.some(isLiveItem)
      ? await deps.workItems.currentConfig()
      : undefined;
  const notes = new Conditions(record.conditions);
  const acted: string[] = [];
  const woke: string[] = [];
  const root = await harness.commit((tx) => tx.conversation(ROOT_CONVERSATION_ID), context);
  const main =
    root === undefined ? undefined : await harness.conversation(ROOT_CONVERSATION_ID, context);

  // A close a person asked for that an earlier instance did not finish, then the look at the live work itself: a dead
  // run started again, a silent worker nudged, a person told once, a subagent nothing runs any more.
  await finishInterruptedCloses(harness, deps.sandboxes, deps.workItems, context);
  const graph = await harness.watchTaskGraph(context);
  let look: MonitorOutcome;
  try {
    look = await lookAtSession({
      harness,
      workItems: deps.workItems,
      graph: () => graph.value,
      now,
      context,
      ...(config === undefined ? {} : { config }),
      ...(deps.spend === undefined ? {} : { spend: deps.spend }),
    });
  } finally {
    await graph.stop();
  }
  const fromLook = recorded(look, items);
  acted.push(...fromLook.acted);
  woke.push(...fromLook.woke);

  // Scheduled instructions: one that asks a turn to look at this work is the cost the supervisor removes, and of two
  // that would do the same thing the earlier one is kept. A chain a person's own cancellation stops is answered where
  // they cancelled; one the session stops here is said here, once, so nothing lapses without a word.
  const schedules = await harness.commit((tx) => liveDeliveries(tx), context);
  const firstOf = new Map<string, LiveDelivery>();
  const stopping: Array<{
    delivery: LiveDelivery;
    id: string;
    signature: string;
    did: string;
    why: string;
  }> = [];
  for (const delivery of [...schedules].sort(
    (left, right) =>
      left.instruction.runAt - right.instruction.runAt ||
      left.instruction.id.localeCompare(right.instruction.id),
  )) {
    const { instruction } = delivery;
    if (delivery.cancelled) continue;
    if (instruction.recurrence !== undefined && supervisesByTurn(instruction.instruction)) {
      stopping.push({
        delivery,
        id: `instruction:${instruction.id}`,
        signature: "supervises",
        did: `cancelled the supervisory instruction ${instruction.id}`,
        why: "it asks a turn to read this session's work, which the session does itself in code",
      });
      continue;
    }
    const job = jobOf(instruction);
    const first = firstOf.get(job);
    if (first === undefined) {
      firstOf.set(job, delivery);
      continue;
    }
    stopping.push({
      delivery,
      id: `duplicate:${instruction.id}`,
      signature: job,
      did: `cancelled ${instruction.id}, which does what ${first.instruction.id} does`,
      why: `it does what ${first.instruction.id} does, so one of them was kept`,
    });
  }
  for (const target of stopping) {
    const at = notes.seen(target.id, target.signature, now);
    if (notes.handled(target.id, target.signature)) continue;
    await stopDelivery(harness, target.delivery, context);
    // The chain this instruction carried cannot continue, and nobody asked for it: the session says which one stopped
    // and why, once, where a person can reschedule it as what they meant. Cancelling is code; saying it is a model
    // turn, so a paused session cancels now and says it when it may spend again.
    const saidId = `said:${target.id}`;
    const saidAt = notes.seen(saidId, target.signature, now);
    const requestId = `${HOST_REQUEST_PREFIX.supervisor}${target.id}`;
    const said =
      !paused &&
      !notes.handled(saidId, target.signature) &&
      (await sayOnce(
        harness,
        main,
        cancelledChainReport(target.delivery.instruction, target.why),
        requestId,
        context,
      ));
    if (said) {
      notes.acted(saidId, target.signature, saidAt, "woke");
      woke.push(requestId);
    }
    notes.acted(target.id, target.signature, at, "cancelled");
    acted.push(target.did);
  }

  // A chain that stopped: a recurring instruction's delivery ended failed or orphaned without carrying the chain on.
  // A recurring instruction arms its next occurrence when it starts, so such a run left nothing behind, and nobody
  // heard why. The session says which instruction stopped and why, once. A cancelled instruction is answered where the
  // person cancelled, and one the session stopped itself is said where it stops it, so neither is repeated here.
  const ended = await harness.commit((tx) => endedDeliveries(tx, ENDED_CHAINS_SCAN), context);
  // An instruction is carried on when a later delivery follows it, live or ended: a successor that ran and ended still
  // carried its chain, so only a chain with nothing after it stopped.
  const carried = new Set(
    [
      ...schedules.map(({ instruction }) => instruction),
      ...ended.map((each) => each.instruction),
    ].flatMap(({ from }) => (from === undefined ? [] : [from])),
  );
  for (const stopped of ended) {
    const { instruction } = stopped;
    if (instruction.recurrence === undefined) continue;
    if (stopped.outcome !== "failed" && stopped.outcome !== "orphaned") continue;
    if (carried.has(instruction.id)) continue;
    const id = `chain:${instruction.id}`;
    const signature = `${stopped.outcome}:${stopped.reason ?? ""}`;
    const at = notes.seen(id, signature, now);
    if (notes.handled(id, signature)) continue;
    // A report is a model turn; a paused session says it when it may spend again.
    if (paused) continue;
    const requestId = `${HOST_REQUEST_PREFIX.supervisor}chain:${instruction.id}`;
    const said = await sayOnce(
      harness,
      main,
      stoppedChainReport(instruction, stopped),
      requestId,
      context,
    );
    notes.acted(id, signature, at, said ? "woke" : "said");
    if (said) woke.push(requestId);
  }

  for (const item of pullItems) {
    const key = itemKey(item);
    const number = pullNumberOf(item)!;
    const pull = await readPull(github!, number);
    if (pull === undefined) continue;
    if (pull.state === "merged") {
      // One already closed by its webhook, its reconcile or an earlier look needs nothing here; what is left of it is
      // the watch of its deploy, which the merged commits' own loop below keeps.
      if (item.merged === true || item.status === "closed") continue;
      // The repository's own close, as its webhook and its reconcile use: an item marked merged here without closing
      // would keep its sandbox, and the webhook arriving later would see the merge as already recorded and stop.
      await closeWorkItem(
        harness,
        deps.sandboxes,
        {
          branch: pull.branch,
          pull: number,
          merged: {
            ...(pull.mergedSha === undefined ? {} : { sha: pull.mergedSha }),
            ...(pull.mergedBy === undefined ? {} : { by: pull.mergedBy }),
          },
          delivery: `supervisor-merge:${number}:${pull.mergedSha ?? "merged"}`,
        },
        context,
        deps.workItems,
      );
      acted.push(`closed ${itemName(item)}, whose pull request merged`);
      continue;
    }
    // A closed pull request waits for nothing of its own; its item's record says where it ended.
    if (pull.state !== "open" && pull.state !== "draft") continue;

    const conflictId = `conflict:${key}`;
    if (pull.mergeable === false) {
      const at = notes.seen(conflictId, pull.head, now);
      // A hand-back and a report are both model turns; a paused session takes neither until it may spend again.
      if (!paused && !notes.handled(conflictId, pull.head)) {
        const requestId = `${HOST_REQUEST_PREFIX.supervisor}conflict:${key}:${pull.head}`;
        if (item.stopped === true || isHolding(item)) {
          // The worker may not update it: a person hears why, once.
          if (await sayOnce(harness, main, conflictReport(item), requestId, context)) {
            woke.push(requestId);
            notes.acted(conflictId, pull.head, at, "woke");
          }
        } else if (!isEnded(item)) {
          await harness.commit(async (tx) => {
            const doc = await tx.doc(WorkItems);
            const current = doc.items[key];
            if (current === undefined) return;
            await deps.workItems.nudge(tx, doc, current, conflictJob(current, pull), config);
          }, context);
          notes.acted(conflictId, pull.head, at, "nudged");
          acted.push(`scheduled the branch update of ${itemName(item)}`);
        }
      }
    }

    const checksId = `checks:${key}`;
    const failing = failingChecks(pull);
    if (pull.state === "open" && failing.length > 0 && runningChecks(pull).length === 0) {
      const signature = `${pull.head}:${failing
        .map((check) => `${check.name}=${check.result}`)
        .sort()
        .join(",")}`;
      const at = notes.seen(checksId, signature, now);
      if (
        !paused &&
        !notes.handled(checksId, signature) &&
        !isEnded(item) &&
        !isHolding(item) &&
        now - at >= SUPERVISOR_CHECK_GRACE_MS
      ) {
        const id = `supervisor-checks:${signature}`;
        const exhaustion = `Checks still fail after ${MAX_AUTO_ROUNDS} automatic repair rounds.`;
        const action = await harness.commit(async (tx) => {
          const doc = await tx.doc(WorkItems);
          const current = doc.items[key];
          if (
            current === undefined ||
            current.pending.length !== 0 ||
            isHolding(current) ||
            pullNumberOf(current) !== number ||
            (current.pushedSha !== undefined && current.pushedSha !== pull.head)
          )
            return undefined;
          // A reset can land after the state change but before the durable request. Retry the same request ID.
          if (current.status === "needs-human" && current.wait === exhaustion)
            return "exhausted" as const;
          if (
            current.status !== "done" ||
            current.prReady !== true ||
            current.handledIds?.includes(id)
          )
            return undefined;
          const rounds = current.autoRounds ?? 0;
          if (rounds >= MAX_AUTO_ROUNDS) {
            moveWorkStatus(
              current,
              "needs-human",
              "automatic feedback: the round limit waits for a person",
            );
            current.wait = exhaustion;
            delete current.prReady;
            return "exhausted" as const;
          }
          current.autoRounds = rounds + 1;
          await deps.workItems.nudge(
            tx,
            doc,
            current,
            {
              id,
              author: current.mergeAccount ?? "",
              auto: true,
              request: checksHandback(current, pull),
            },
            config,
          );
          return "queued" as const;
        }, context);
        if (action === "queued") {
          notes.acted(checksId, signature, at, "nudged");
          acted.push(`scheduled repair of ${itemName(item)}'s failing checks`);
        } else if (action === "exhausted") {
          const requestId = `${HOST_REQUEST_PREFIX.supervisor}checks-exhausted:${key}:${pull.head}`;
          const report =
            `[work item ${itemName(item)}] Checks still fail after ${MAX_AUTO_ROUNDS} automatic repair rounds. A person needs to take over. ${item.prUrl ?? ""}`.trim();
          if (await sayOnce(harness, main, report, requestId, context)) woke.push(requestId);
          notes.acted(checksId, signature, at, "woke");
        }
      }
    }

    const mergeId = `merge:${key}`;
    // Ready, proven and green under a rule that lets the item merge — and resting, so no run of its own owns it.
    // What the harness does about it is the item's own delivery, once per head: `mergeDecision` decides it from the
    // rule, the proof, the checks and the review state. A head whose checks had not settled is not this look's: the
    // item's own watch proves it when they settle, and the delivery follows that.
    const ready =
      item.status === "done" &&
      item.prReady === true &&
      item.sandbox === "linux" &&
      item.mergeAccount === undefined &&
      // Ready is a verdict on a commit: a head someone pushed after it is not the commit that verdict covers.
      (item.pushedSha === undefined || item.pushedSha === pull.head) &&
      isGreen(pull) &&
      item.unproven === undefined &&
      mergeRule(item, config) === "auto" &&
      !isHolding(item) &&
      item.pending.length === 0 &&
      item.question === undefined;
    if (ready) {
      const at = notes.seen(mergeId, pull.head, now);
      if (!notes.handled(mergeId, pull.head)) {
        await harness.commit(async (tx) => {
          await deps.workItems.deliverReady(tx, await tx.doc(WorkItems), config);
        }, context);
        notes.acted(mergeId, pull.head, at, "delivery");
        acted.push(`gave ${itemName(item)} its delivery turn`);
      }
    }
  }

  // A merge production has not taken: one report per build and deployed version, after the grace period, and only
  // where the build serving now can be read and is older than the merge. A build on top of the merge is the deploy
  // that landed — the merge after it on the base branch replaces it — and never a rollback.
  const deployedVersion = deps.deployedVersion();
  const deployed = [...record.deployed];
  for (const item of items) {
    const sha = item.mergedSha;
    if (sha === undefined || item.merged !== true) continue;
    if (deployed.some((each) => sameCommit(each, sha))) continue;
    // The same comparison the `deploy_state` tool makes, so the alarm and the tool can never disagree: the build
    // serving now contains the merge (its deploy landed), the merge contains the build (older, the one state a
    // rollback leaves), or nothing is known.
    const standing =
      deps.gh === undefined || deps.repo === undefined
        ? ("unknown" as const)
        : (await deployStanding(deps.gh, deps.repo, deployedVersion, sha)).standing;
    if (standing === "landed") {
      deployed.push(sha);
      // A person already heard of this merge: what the record holds as done is a report that its deploy did not
      // land, and the build serving now says otherwise. One line retracts it, once per merge.
      const requestId = `${HOST_REQUEST_PREFIX.supervisor}deploy-corrected:${sha}`;
      const reported = record.conditions[`deploy:${sha.toLowerCase()}`]?.did !== undefined;
      if (
        reported &&
        !paused &&
        (await sayOnce(
          harness,
          main,
          deployCorrection(item, sha, deployedVersion),
          requestId,
          context,
        ))
      )
        woke.push(requestId);
      continue;
    }
    // Nothing is known about the build serving now — a tag GitHub cannot read among the reasons — or the two lines
    // contain neither: no evidence of a rollback, and so nothing a person hears.
    const id = `deploy:${sha.toLowerCase()}`;
    if (standing === "unknown") {
      if (record.conditions[id]?.did !== undefined) notes.keep(id);
      continue;
    }
    const signature = `${sha}:${deployedVersion}`;
    const at = notes.seen(id, signature, now);
    if (notes.handled(id, signature)) continue;
    const waited = now - at;
    if (waited < SUPERVISOR_DEPLOY_GRACE_MS) continue;
    const requestId = `${HOST_REQUEST_PREFIX.supervisor}deploy:${sha}:${deployedVersion}`;
    if (
      !paused &&
      (await sayOnce(
        harness,
        main,
        deployReport(item, sha, deployedVersion, waited),
        requestId,
        context,
      ))
    ) {
      woke.push(requestId);
      notes.acted(id, signature, at, "woke");
    }
  }

  // An ended item whose own record still reports a failure, a wait or a hold it no longer has.
  for (const item of items) {
    if (!staleRecord(item)) continue;
    const key = itemKey(item);
    const id = `record:${key}`;
    const signature = `${item.status}:${item.summary ?? ""}:${item.error ?? ""}:${item.held === true}`;
    const at = notes.seen(id, signature, now);
    if (notes.handled(id, signature)) continue;
    await harness.commit(async (tx) => {
      const current = (await tx.doc(WorkItems)).items[key];
      if (current === undefined) return;
      // The failure and the hold the record still reports are cleared whatever its summary says: an item that ended
      // is not failed and waits for nothing, and a summary that already reads as the end does not prove otherwise.
      delete current.error;
      delete current.held;
      if (current.summary !== endedSummary(current)) current.summary = endedSummary(current);
    }, context);
    notes.acted(id, signature, at, "corrected");
    acted.push(`corrected the record of ${itemName(item)}`);
  }

  const conditions = notes.store();
  const grew = deployed.length !== record.deployed.length;
  if (conditions !== undefined || grew) {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(Supervision);
      if (conditions !== undefined) doc.conditions = conditions;
      if (grew) doc.deployed = deployed.slice(-DEPLOYED_KEPT);
    }, context);
  }

  const subagents = await harness.snapshot(Subagents, ROOT_CONVERSATION_ID, context);
  const liveAgents = Object.values(subagents?.agents ?? {}).filter(
    (record) => record.state === "queued" || record.state === "running",
  ).length;
  return {
    watched:
      items.filter((item) => isWatched(item, deployed)).length + schedules.length + liveAgents,
    acted,
    woke,
  };
}

/** Whether the session's next look is armed, and why it is not when it could not be. */
export type SupervisorArming = {
  /** A supervisor task is live, so the session's next look is armed and the alarm carries its sleep. */
  readonly armed: boolean;
  /** What stopped it from arming, when it could not. */
  readonly reason?: string;
};

export type SupervisorExtension = {
  readonly extension: Extension;
  readonly task: Task<SupervisorInput, SupervisorState, null, object>;
  /** One look, as the task makes it. */
  supervise(harness: Harness, now: number, context: Context): Promise<SupervisionOutcome>;
  /**
   * Arms the session's next look: starts its one supervisor when none is live, whether or not anything is watched.
   * Called as the session opens, from its alarm, and when the Harness reports nothing armed. It never throws: a
   * session that cannot arm its heartbeat answers so, and its host says once that it has stopped watching.
   */
  ensure(harness: Harness, context: Context): Promise<SupervisorArming>;
  /**
   * Says once, in one sentence, that the session has stopped watching: nothing is armed to look at its work. A session
   * that watches nothing must never look healthy, so this is the one thing it says when it cannot fix that itself.
   */
  stoppedWatching(harness: Harness, reason: string, context: Context): Promise<boolean>;
};

/**
 * The session's supervisor as harness code: one durable task, asleep between the looks it takes on its own, which
 * replaces the periodic monitor and the hourly prompt that used to look at this work a model turn at a time.
 */
export function createSupervisorExtension(deps: SupervisorDeps): SupervisorExtension {
  const interval = deps.intervalMs ?? SUPERVISOR_INTERVAL_MS;

  const SuperviseSession = defineTask<SupervisorInput, SupervisorState, null>({
    name: TASK_KIND.supervisor,
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      // A durable sleep: the task holds no invocation until the look's time, and the alarm the session arms carries
      // that deadline across an eviction.
      wait: (task, runtime, context) =>
        runtime.sleepUntil(
          task.state.checkpoint.until ?? runtime.now() + (task.input.everyMs ?? interval),
          { phase: "look" },
          context,
        ),
      look: async (task, runtime, context) => {
        const now = runtime.now();
        const harness = deps.harness?.();
        if (harness === undefined) throw new Error("The supervisor has no Harness to read");
        const outcome = await superviseSession(deps, harness, now, context);
        // One quiet machine line when it acted, and nothing at all when nothing was wrong.
        if (outcome.acted.length + outcome.woke.length > 0) {
          console.log(
            JSON.stringify({
              message: "Session supervisor acted",
              acted: outcome.acted,
              woke: outcome.woke,
            }),
          );
        }
        // The next look is always armed, whether or not anything is watched: a heartbeat that stops when the work
        // does is a session that stops watching without saying so. A look with nothing to watch costs no model turn
        // and no read of GitHub, only its own short read of the session's durable state.
        await runtime.sleepUntil(
          now + (task.input.everyMs ?? interval),
          { phase: "look" },
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  const live = async (tx: Tx): Promise<boolean> => {
    for (const status of SUPERVISOR_STATUSES) {
      const page = await tx.scanTasks({ kind: TASK_KIND.supervisor, status }, 1, undefined);
      if (page.items.some((record) => record.abortRequested !== true)) return true;
    }
    return false;
  };

  async function ensure(harness: Harness, context: Context): Promise<SupervisorArming> {
    try {
      // The task names the session's main conversation as its owner, so that conversation must exist: the session
      // opens it as it opens, before arming this, so that write stays out of the Harness's own commit here. Opening a
      // conversation inside this commit can land beside one the Harness is already making, and the storage refuses the
      // second document.
      const created = await harness.commit(async (tx) => {
        if (await live(tx)) return false;
        // The heartbeat is the session's own, so it is armed whether or not anything is watched: a session that
        // watches nothing must never look healthy, and the look that finds nothing is what keeps it armed.
        await tx.createTask(
          SuperviseSession,
          { everyMs: interval },
          {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          },
        );
        return true;
      }, context);
      // The new task runs to its first sleep, whose deadline the session's alarm then carries.
      if (created) harness.resume();
      return { armed: true };
    } catch (error) {
      return { armed: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async function stoppedWatching(
    harness: Harness,
    reason: string,
    context: Context,
  ): Promise<boolean> {
    // A message is a model turn; a paused session says it when it may spend again, and the session retries arming at
    // its next opportunity.
    if (deps.spend?.spend() !== undefined) return false;
    const root = await harness.commit((tx) => tx.conversation(ROOT_CONVERSATION_ID), context);
    const main =
      root === undefined ? undefined : await harness.conversation(ROOT_CONVERSATION_ID, context);
    // Once, as the request asks: a session that cannot arm its heartbeat says so in one sentence and does not repeat
    // itself on every attempt, so a failure that persists costs one message rather than one per wake.
    const requestId = `${HOST_REQUEST_PREFIX.supervisor}stopped-watching`;
    return sayOnce(harness, main, stoppedWatchingReport(reason), requestId, context);
  }

  return {
    extension: defineExtension({ name: "supervisor", tasks: [SuperviseSession] }),
    task: SuperviseSession,
    supervise: (harness, now, context) => superviseSession(deps, harness, now, context),
    ensure,
    stoppedWatching,
  };
}
