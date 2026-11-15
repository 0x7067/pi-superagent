import type { BlockedReason, TaskGraph, TaskGraphNode } from "@earendil-works/pi-durable";

/** Why a task cannot run, in words. */
export const BLOCKED_REASON: Readonly<Record<BlockedReason, string>> = {
  missing_task: "no installed task definition",
  task_too_old: "task definition too old",
  migration_failed: "task migration failed",
};

export interface StatusOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  /** The zone as an offset in minutes east of UTC, for a runtime that gives no zone name; it wins over `timeZone`. */
  readonly utcOffset?: number;
  /** False when the view tells a wake-up time itself (from a row's `sleep`): the status then leaves it out. */
  readonly wakeTimes?: boolean;
}

const wakeTime = (
  until: number,
  { locale, timeZone, utcOffset, wakeTimes }: StatusOptions,
): string =>
  wakeTimes === false
    ? ""
    : utcOffset === undefined
      ? new Date(until).toLocaleString(locale, { timeZone })
      : new Date(until + utcOffset * 60_000).toLocaleString(locale, { timeZone: "UTC" });

/** A task's state in words; a sleeping task's wake-up time is told in the viewer's locale and zone unless given. */
export const taskStatus = (node: TaskGraphNode, options: StatusOptions = {}): string => {
  const state = node.state;
  switch (state.status) {
    case "pending":
      return `Pending · ${state.phase}`;
    case "running":
      return `Running · ${state.phase}`;
    case "sleeping":
      return `Sleeping until ${wakeTime(state.until, options)} · ${state.phase}`;
    case "waiting":
      return `Waiting for ${state.on.map((id) => `#${id}`).join(", ")} · ${state.policy === "failFast" ? "fail fast" : "all settled"}`;
    case "completing":
      return `Finishing · ${state.outcome}`;
  }
};

export interface ActivityRow {
  readonly id: number;
  /** How deeply the task is nested under the one that owns it; 0 for a root. */
  readonly depth: number;
  readonly kind: string;
  /** What the task does now, as the engine says it; `status` is the same in words. */
  readonly state: TaskGraphNode["state"]["status"];
  readonly status: string;
  /** The tasks a waiting task waits for; empty for any other. */
  readonly waitingOn: readonly number[];
  /** Why the task cannot run, when it cannot; `blocked` is the same in words, or "". */
  readonly blockedBy?: BlockedReason;
  readonly blocked: string;
  readonly conversationId: number;
  readonly owner: number | undefined;
  readonly background: boolean;
  readonly aborting: boolean;
  /** The conversations this task owns. */
  readonly owns: readonly number[];
  /** When a sleeping task wakes (epoch milliseconds) and its phase, for a view that tells the time itself. */
  readonly sleep?: { readonly until: number; readonly phase: string };
}

export interface Activity {
  /** False until the session sent its task graph. */
  readonly loaded: boolean;
  readonly count: number;
  readonly countLabel: string;
  /** The tasks in the order the panel lists them: each root, then what it owns, depth first, by id. */
  readonly rows: readonly ActivityRow[];
}

/**
 * The activity panel's content. Nodes are sorted by id; a task nests under the task that owns it, else under the task
 * that owns its conversation; a task with no such parent (or that would be its own) is a root.
 */
export const buildActivity = (
  graph: TaskGraph | undefined,
  options: StatusOptions = {},
): Activity => {
  const nodes = Object.values(graph?.tasks ?? {}).sort((left, right) => left.id - right.id);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<number, TaskGraphNode[]>();
  const roots: TaskGraphNode[] = [];
  for (const node of nodes) {
    const directOwner = node.owner === undefined ? undefined : nodesById.get(node.owner);
    const conversationOwner =
      directOwner === undefined
        ? nodes.find((candidate) => candidate.conversations.includes(node.conversationId))
        : undefined;
    const parent = directOwner ?? conversationOwner;
    if (parent === undefined || parent.id === node.id) {
      roots.push(node);
      continue;
    }
    const siblings = children.get(parent.id) ?? [];
    siblings.push(node);
    children.set(parent.id, siblings);
  }
  const rows: ActivityRow[] = [];
  const seen = new Set<number>();
  const visit = (node: TaskGraphNode, depth: number): void => {
    // A cycle of ownership is not reachable from a root; the guard keeps a malformed graph from looping.
    if (seen.has(node.id)) return;
    seen.add(node.id);
    rows.push({
      id: node.id,
      depth,
      kind: node.kind,
      state: node.state.status,
      status: taskStatus(node, options),
      waitingOn: node.state.status === "waiting" ? [...node.state.on] : [],
      ...(node.blocked === undefined ? {} : { blockedBy: node.blocked }),
      blocked: node.blocked === undefined ? "" : `Blocked · ${BLOCKED_REASON[node.blocked]}`,
      conversationId: node.conversationId,
      owner: node.owner,
      background: node.background,
      aborting: node.abortRequested,
      owns: [...node.conversations],
      ...(node.state.status === "sleeping"
        ? { sleep: { until: node.state.until, phase: node.state.phase } }
        : {}),
    });
    for (const child of children.get(node.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return {
    loaded: graph !== undefined,
    count: nodes.length,
    countLabel: `${nodes.length} active task${nodes.length === 1 ? "" : "s"}`,
    rows,
  };
};
