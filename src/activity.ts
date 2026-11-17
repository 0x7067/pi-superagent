import type { Context } from "@earendil-works/chord/context";
import type {
  ConversationId,
  Harness,
  TaskGraph,
  TaskGraphNode,
  TaskId,
} from "@earendil-works/pi-durable";
import { type ActivityGraph, type ActivityTask, TASK_KIND } from "./protocol.ts";
import { Subagents } from "./subagents.ts";
import { keyOf, type RunInput, WorkItems } from "./workitems.ts";

/** What the tagger reads of the session: a task's input, and the documents that say which conversation it serves. */
export interface ActivityReader {
  input(id: TaskId, context: Context): Promise<unknown>;
  workItemConversation(key: string, context: Context): Promise<number | undefined>;
  subagent(
    parent: ConversationId,
    id: string,
    context: Context,
  ): Promise<{ conversationId: number; label: string } | undefined>;
}

/** What the tagger adds to a task: the conversation it works for, and the work's name when that has no other. */
type Tag = { readonly subject: number; readonly label?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The conversation a task works for, when the engine files it under another: a work item's run task and a triage
 * under the main conversation, a subagent's tasks under the one that spawned it, with the subagent's label.
 * Undefined for any other task.
 */
const tagOf = async (
  node: TaskGraphNode,
  read: ActivityReader,
  context: Context,
): Promise<Tag | undefined> => {
  switch (node.kind) {
    case TASK_KIND.workItemRun: {
      const input = await read.input(node.id, context);
      if (!isRecord(input)) return undefined;
      const subject = await read.workItemConversation(keyOf(input as RunInput), context);
      return subject === undefined ? undefined : { subject };
    }
    case TASK_KIND.triage: {
      const input = await read.input(node.id, context);
      return isRecord(input) && typeof input.conversationId === "number"
        ? { subject: input.conversationId }
        : undefined;
    }
    case TASK_KIND.subagentRun:
    case TASK_KIND.subagentFlush: {
      const input = await read.input(node.id, context);
      if (!isRecord(input) || typeof input.id !== "string") return undefined;
      const record = await read.subagent(node.conversationId, input.id, context);
      return record === undefined
        ? undefined
        : { subject: record.conversationId, label: record.label };
    }
    default:
      return undefined;
  }
};

/**
 * Tags each live task with the conversation it works for. A task's input never changes, so each task is looked up
 * once while it lives; a task that leaves the graph leaves the cache.
 */
export class ActivityTagger {
  readonly #tags = new Map<number, Tag | undefined>();

  readonly #read: ActivityReader;
  readonly #context: Context;

  constructor(read: ActivityReader, context: Context) {
    this.#read = read;
    this.#context = context;
  }

  async tag(graph: TaskGraph): Promise<ActivityGraph> {
    const live = new Set(Object.values(graph.tasks).map(({ id }) => id as number));
    for (const id of this.#tags.keys()) if (!live.has(id)) this.#tags.delete(id);
    const tasks: Record<string, ActivityTask> = {};
    for (const [key, node] of Object.entries(graph.tasks)) {
      if (!this.#tags.has(node.id)) {
        this.#tags.set(node.id, await tagOf(node, this.#read, this.#context));
      }
      const tag = this.#tags.get(node.id);
      tasks[key] =
        tag === undefined || tag.subject === node.conversationId ? node : { ...node, ...tag };
    }
    return { tasks };
  }
}

/** The tagger's reads over a harness: none of them writes. */
export const harnessActivityReader = (
  harness: Pick<Harness, "getTask" | "snapshot">,
): ActivityReader => ({
  input: async (id, context) => (await harness.getTask(id, context))?.input,
  workItemConversation: async (key, context) =>
    (await harness.snapshot(WorkItems, context))?.items[key]?.conversationId,
  subagent: async (parent, id, context) => {
    const record = (await harness.snapshot(Subagents, parent, context))?.agents[id];
    return record === undefined
      ? undefined
      : { conversationId: record.conversationId, label: record.label };
  },
});
