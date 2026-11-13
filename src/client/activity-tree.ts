import type { BlockedReason, TaskGraph, TaskGraphNode } from "@earendil-works/pi-durable";

export const BLOCKED_REASON_LABEL: Readonly<Record<BlockedReason, string>> = {
  missing_task: "Blocked · no installed task definition",
  task_too_old: "Blocked · task definition too old",
  migration_failed: "Blocked · task migration failed",
};

export interface StatusOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  /** The zone as an offset in minutes east of UTC, for a runtime that gives no zone name; it wins over `timeZone`. */
  readonly utcOffset?: number;
}

const wakeTime = (until: number, { locale, timeZone, utcOffset }: StatusOptions): string =>
  utcOffset === undefined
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
  readonly status: string;
  readonly blocked: string;
  readonly conversationId: number;
  readonly owner: number | undefined;
  readonly background: boolean;
  readonly aborting: boolean;
  /** The conversations this task owns. */
  readonly owns: readonly number[];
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
      status: taskStatus(node, options),
      blocked: node.blocked === undefined ? "" : BLOCKED_REASON_LABEL[node.blocked],
      conversationId: node.conversationId,
      owner: node.owner,
      background: node.background,
      aborting: node.abortRequested,
      owns: [...node.conversations],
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
