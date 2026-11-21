import type { BlockedReason } from "@earendil-works/pi-durable";
import { type ActivityGraph, type ActivityTask, TASK_KIND } from "../protocol.ts";

/** Why a task cannot go on, in words a person reads: what happened to the version that runs it. */
export const BLOCKED_REASON: Readonly<Record<BlockedReason, string>> = {
  missing_task: "Stopped: the running version no longer has this kind of task",
  task_too_old: "Stopped: started by a newer version than the one running",
  migration_failed: "Stopped: could not be carried over to the running version",
};

/** Where a piece of work stands: it cannot go on, something runs now, or all of it sleeps or waits its turn. */
export type ActivitySection = "stuck" | "working" | "waiting";

/** What a piece of work is, as far as its tasks tell; its title comes from the conversation and its work item. */
export type ActivityRole = "work" | "subagent" | "triage" | "chat";

/** One piece of work: the live tasks of one conversation, told as one row. */
export interface ActivityUnit {
  readonly conversationId: number;
  readonly role: ActivityRole;
  /** Its name when its conversation has no other, as the server tells it (a subagent's label), or "". */
  readonly label: string;
  readonly section: ActivitySection;
  /** What it does now, in plain words; for a stuck one, why it stopped. */
  readonly doing: string;
  /** When what it waits for is next looked at (epoch milliseconds), or 0. */
  readonly wakeAt: number;
}

export interface Activity {
  /** False until the session sent its tasks. */
  readonly loaded: boolean;
  /** Stuck first, then working, then waiting; by conversation within each, so the main one leads. */
  readonly units: readonly ActivityUnit[];
}

/** Plumbing: each finishes at once or is told elsewhere (the Scheduled section), unless it cannot go on. */
const QUIET: ReadonlySet<string> = new Set([
  TASK_KIND.anchor,
  TASK_KIND.subagentFlush,
  TASK_KIND.scheduledDelivery,
  TASK_KIND.supervisor,
]);

/** A work item's run, by the phase it is in or wakes into. */
const WORK_PHASE: Readonly<Record<string, string>> = {
  ack: "Starting",
  prepare: "Preparing the sandbox",
  run: "Working",
  publish: "Opening the pull request",
  evidence: "Attaching the evidence",
  checks: "Waiting for checks",
  reply: "Replying",
  report: "Reporting back",
};

/** The engine's own tasks, by what they do; the later of two running at once is the one a person wants to hear of. */
const ENGINE: Readonly<Record<string, string>> = {
  "pi.generation": "Thinking",
  "pi.compaction": "Compacting the conversation",
  "pi.tool": "Running a tool",
};
const ENGINE_RANK = Object.keys(ENGINE);

/** The tasks that drive a piece of work: they say what it is about when nothing more telling runs. */
const DRIVERS: ReadonlySet<string> = new Set([
  TASK_KIND.workItemRun,
  TASK_KIND.subagentRun,
  TASK_KIND.triage,
]);

const isRunning = ({ state }: ActivityTask): boolean =>
  state.status === "running" || state.status === "completing";

/** One task's state in words. */
const doingOf = (task: ActivityTask): string => {
  const { state } = task;
  if (task.abortRequested || state.status === "completing") return "Stopping";
  if (state.status === "pending") return "Queued";
  if (task.kind === TASK_KIND.workItemRun) {
    // A reply that sleeps tries Slack again later.
    if (state.phase === "reply" && state.status === "sleeping") return "Retrying the reply";
    return WORK_PHASE[state.phase] ?? "Working";
  }
  if (task.kind === TASK_KIND.triage) return "Reading the request";
  // A call parked at the approvals gate waits for a person, not for a retry.
  if (task.approval !== undefined) return "Waiting for your OK";
  const engine = ENGINE[task.kind];
  // The engine's step sleeps only to try a failed model request again, or to look again for a deferred answer.
  if (engine !== undefined) return state.status === "sleeping" ? "Waiting to try again" : engine;
  if (state.status === "sleeping") return "Waiting";
  if (state.status === "waiting") return "Waiting for its steps";
  return "Working";
};

/**
 * How telling a step is of its conversation's state: what runs (the engine's latest kind of step first, then the
 * driver), then what sleeps, which has a time to tell, then the rest.
 */
const weight = (task: ActivityTask): number =>
  isRunning(task)
    ? task.kind in ENGINE
      ? 4 + ENGINE_RANK.indexOf(task.kind)
      : DRIVERS.has(task.kind)
        ? 3
        : 2
    : task.state.status === "sleeping"
      ? 1
      : 0;

const roleOf = (tasks: readonly ActivityTask[]): ActivityRole =>
  tasks.some(({ kind }) => kind === TASK_KIND.workItemRun)
    ? "work"
    : tasks.some(({ kind }) => kind === TASK_KIND.triage)
      ? "triage"
      : tasks.some(({ kind }) => kind === TASK_KIND.subagentRun)
        ? "subagent"
        : "chat";

const ORDER: Readonly<Record<ActivitySection, number>> = { stuck: 0, working: 1, waiting: 2 };

/**
 * The Activity tab's content: the live tasks grouped by the conversation they work for (the server's `subject`, else
 * the one the engine filed them under), each group told by its most telling task.
 */
export const buildActivity = (graph: ActivityGraph | undefined): Activity => {
  const byConversation = new Map<number, ActivityTask[]>();
  for (const task of Object.values(graph?.tasks ?? {})) {
    const conversationId = task.subject ?? task.conversationId;
    byConversation.set(conversationId, [...(byConversation.get(conversationId) ?? []), task]);
  }
  const units: ActivityUnit[] = [];
  for (const [conversationId, tasks] of byConversation) {
    const role = roleOf(tasks);
    const label = tasks.find((task) => task.label !== undefined)?.label ?? "";
    const blocked = tasks.find((task) => task.blocked !== undefined)?.blocked;
    if (blocked !== undefined) {
      units.push({
        conversationId,
        role,
        label,
        section: "stuck",
        doing: BLOCKED_REASON[blocked],
        wakeAt: 0,
      });
      continue;
    }
    // A watch is a resting item's, asleep between looks at a pull request that needs nobody: a healthy state takes
    // no space, so the watch shows nothing.
    const shown = tasks.filter(
      ({ kind, state }) =>
        !QUIET.has(kind) &&
        !(kind === TASK_KIND.workItemRun && "phase" in state && state.phase === "watch"),
    );
    // While the engine has steps in the conversation, they are its state: a driver that runs only awaits them (a
    // work item's run waits on its worker's turn), so a model that sleeps before trying again leaves the work waiting.
    const engine = shown.filter(({ kind }) => kind in ENGINE);
    const steps = (engine.length > 0 ? engine : shown).toSorted(
      (left, right) => weight(right) - weight(left) || left.id - right.id,
    );
    const lead = steps[0];
    if (lead === undefined) continue;
    units.push({
      conversationId,
      role,
      label,
      section: steps.some(isRunning) ? "working" : "waiting",
      doing: doingOf(lead),
      // A sleep that waits only for a signal has no time to name: it shows no wake time.
      wakeAt: lead.state.status === "sleeping" ? (lead.state.until ?? 0) : 0,
    });
  }
  return {
    loaded: graph !== undefined,
    units: units.toSorted(
      (left, right) =>
        ORDER[left.section] - ORDER[right.section] || left.conversationId - right.conversationId,
    ),
  };
};
