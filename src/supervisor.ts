import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type SubmissionId,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Task,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  biggestEntries,
  DISK_CLEAR_PERCENT,
  DISK_FULL_PERCENT,
  diskPercent,
  type DiskUsage,
  diskUsage,
  lowDiskReport,
} from "./computer.ts";
import type { SpendGate } from "./model-spend.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import { TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import {
  recurrenceWhen,
  type EndedDelivery,
  endedDeliveries,
  type LiveDelivery,
  liveDeliveries,
  type ScheduledInstruction,
  stopDelivery,
} from "./schedule.ts";
import { type SubagentRecord, Subagents } from "./subagents.ts";

/**
 * How often the supervisor looks. It is the session's own, a default rather than a setting, and it runs whether or not
 * anything is watched — the look is what keeps the session's heartbeat armed, and a session that watches nothing must
 * never look healthy.
 */
export const SUPERVISOR_INTERVAL_MS = 5 * 60_000;

/** How many ended deliveries one look reads: enough for the chains a session's cadence produces between two looks. */
const ENDED_CHAINS_SCAN = 20;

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
 * The session's record of its supervision: every condition it acted on. It lives in session storage, so an evicted
 * instance resumes with the same record and wakes nobody twice for one condition. A record an earlier version stored
 * also holds `deployed`, the merges its pull request watch confirmed, which nothing reads any more.
 */
export const Supervision = defineDoc<{
  conditions: Record<string, SupervisorCondition>;
  deployed?: string[];
}>({
  kind: "app.supervision",
  version: 1,
  scope: "session",
  initial: () => ({ conditions: {} }),
  checkpointWhen: () => false,
});

type SupervisorState = { phase: "wait"; until?: number } | { phase: "look"; until?: number };

/**
 * What one supervisor task keeps as its own: how often it looks. It is stored with the task, so a restart resumes the
 * cadence the session started it with.
 */
export type SupervisorInput = { everyMs?: number };

export type SupervisorDeps = {
  /** The session's Harness; the task reads it here because only the session opens one. */
  readonly harness?: () => Harness | undefined;
  /**
   * The session's model spend. A look that finds the session may not spend does everything it does in code —
   * cancelling a duplicate — and nothing that would start a model turn: no report, which waits for the look that
   * finds the session may spend again.
   */
  readonly spend?: SpendGate;
  /** How often a look runs. */
  readonly intervalMs?: number;
  /**
   * The workspace's computer, whose disk a look reads after a bot used it: a look that wakes nothing does not wake
   * the computer either.
   */
  readonly computer?: {
    /** Whether a bot used the computer since the last look asked; asking clears it. */
    readonly used: () => Promise<boolean>;
    readonly port: () => SandboxPort;
  };
};

/** The condition of a computer that is almost full: one state, said once until the disk falls below the line again. */
const DISK_CONDITION = "disk";
const DISK_FULL = "full";

/** What one look found and did: what it watched, what it did without a model, and what it woke a model for. */
export type SupervisionOutcome = {
  /** Pieces of work watched: scheduled instructions and live subagents. */
  readonly watched: number;
  /** What it did in code, one plain phrase each, in the order it did it. */
  readonly acted: readonly string[];
  /** The conditions that woke a model, by the request id each submission is made once under. */
  readonly woke: readonly string[];
};

/**
 * The same job, as two instructions describe it: the same words, in the same conversation, and the same time. A
 * recurring instruction's time is its cadence in its timezone, and for one on chosen days also its local time; a one-off's is its own deadline, so two reminders
 * with the same words at different hours are two jobs, and both wait. A chain's own next occurrence is a job of its
 * own: it does what the instruction it follows does, and cancelling it as a duplicate would stop the chain.
 */
const jobOf = (instruction: ScheduledInstruction): string => {
  const words = instruction.instruction.trim().replace(/\s+/g, " ").toLowerCase();
  const { recurrence } = instruction;
  const when =
    recurrence === undefined
      ? `once at ${instruction.runAt}`
      : recurrenceWhen(recurrence, instruction.runAt);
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

/** What a person hears when a subagent will never report: nothing runs it any more. */
const strandedReport = (record: SubagentRecord): string =>
  `[subagent ${record.id} · ${record.label}] stopped: no task runs it and it sent no result, so it will not report again.`;

/**
 * Says one thing in a conversation, unless it was said already: a request id the conversation holds is not submitted
 * again, so a look that repeats costs nothing and a person hears of one condition once.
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
    (await harness.commit(async (tx): Promise<SubmissionId | undefined> => {
      if ((await tx.submissionByRequest(conversation.id, requestId)) !== undefined)
        return undefined;
      return conversation.submit(tx, { type: "input", content, whenBusy: "followUp", requestId });
    }, context)) !== undefined
  );
}

/** The subagent ids a live run task works for: the graph holds only live tasks, and a task's input never changes. */
async function liveSubagentRuns(harness: Harness, context: Context): Promise<Set<string>> {
  const graph = await harness.watchTaskGraph(context);
  try {
    const ids = new Set<string>();
    for (const node of Object.values(graph.value.tasks)) {
      if (node.kind !== TASK_KIND.subagentRun) continue;
      const input = (await harness.getTask(node.id, context))?.input;
      if (typeof input === "object" && input !== null && "id" in input) ids.add(String(input.id));
    }
    return ids;
  } finally {
    await graph.stop();
  }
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

/**
 * One look at the session's work, done in code and without a model turn —
 *
 * - a subagent that is queued or running with no task to run it is reported once: it will never report again;
 * - of two instructions that would do the same thing, the later one is cancelled;
 * - a recurring instruction whose delivery ended failed or orphaned without carrying the chain on wakes a person once,
 *   saying which instruction stopped and why;
 * - a computer a bot used that is almost full wakes the main conversation's bot once, to tell the person and offer to
 *   delete its biggest entries.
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
  const record = (await harness.snapshot(Supervision, context)) ?? { conditions: {} };
  const notes = new Conditions(record.conditions);
  const acted: string[] = [];
  const woke: string[] = [];
  const root = await harness.commit((tx) => tx.conversation(ROOT_CONVERSATION_ID), context);
  const main =
    root === undefined ? undefined : await harness.conversation(ROOT_CONVERSATION_ID, context);

  // A subagent its registry calls queued or running, with no live task to run it, will never report: a person hears
  // so once. A report is a model turn, so a paused session says it when it may spend again.
  const registry =
    root === undefined
      ? undefined
      : await harness.snapshot(Subagents, ROOT_CONVERSATION_ID, context);
  const liveAgents = Object.values(registry?.agents ?? {}).filter(
    (agent) => agent.state === "queued" || agent.state === "running",
  );
  if (!paused && liveAgents.length > 0) {
    const running = await liveSubagentRuns(harness, context);
    for (const agent of liveAgents) {
      if (running.has(agent.id)) continue;
      const requestId = `${HOST_REQUEST_PREFIX.monitorReport}subagent:${agent.id}`;
      if (await sayOnce(harness, main, strandedReport(agent), requestId, context))
        woke.push(requestId);
    }
  }

  // Of two scheduled instructions that would do the same thing the earlier one is kept. A chain a person's own
  // cancellation stops is answered where they cancelled; one the session stops here is said here, once, so nothing
  // lapses without a word.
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

  // The computer almost full: the main conversation's bot is told once, names the biggest entries and offers to
  // delete them, deleting nothing without the person's yes. Telling it is a model turn, so a paused session tells it
  // when it may spend again; until then the disk is read at every look, used or not.
  if (deps.computer !== undefined) {
    const held = record.conditions[DISK_CONDITION];
    const pending = held !== undefined && held.did === undefined;
    let disk: DiskUsage | undefined;
    try {
      if ((await deps.computer.used()) || pending) disk = await diskUsage(deps.computer.port());
    } catch (error) {
      console.log(
        JSON.stringify({
          message: "Reading the computer's disk failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    if (disk === undefined) {
      if (held !== undefined) notes.keep(DISK_CONDITION);
    } else if (
      diskPercent(disk) >= DISK_FULL_PERCENT ||
      (held !== undefined && diskPercent(disk) >= DISK_CLEAR_PERCENT)
    ) {
      const at = notes.seen(DISK_CONDITION, DISK_FULL, now);
      if (!paused && !notes.handled(DISK_CONDITION, DISK_FULL)) {
        const biggest = await biggestEntries(deps.computer.port()).catch(() => []);
        // One request per crossing: a disk that fell below the line and filled again is a new one, said again.
        const requestId = `${HOST_REQUEST_PREFIX.supervisor}disk:${at}`;
        const said = await sayOnce(harness, main, lowDiskReport(disk, biggest), requestId, context);
        notes.acted(DISK_CONDITION, DISK_FULL, at, said ? "woke" : "said");
        if (said) woke.push(requestId);
      }
    }
  }

  const conditions = notes.store();
  if (conditions !== undefined) {
    await harness.commit(async (tx) => {
      (await tx.doc(Supervision)).conditions = conditions;
    }, context);
  }

  return {
    watched: schedules.length + liveAgents.length,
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
