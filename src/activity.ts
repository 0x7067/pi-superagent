import type { Context } from "@earendil-works/chord/context";
import type {
  ConversationId,
  Harness,
  TaskGraph,
  TaskGraphNode,
  TaskId,
} from "@earendil-works/pi-durable";
import type { ActivityGraph, ActivityTask } from "./protocol.ts";
import { SUBAGENT_FLUSH_KIND, SUBAGENT_RUN_KIND, Subagents } from "./subagents.ts";
import { keyOf, type RunInput, TRIAGE_KIND, WORK_ITEM_RUN_KIND, WorkItems } from "./workitems.ts";

/** What the tagger reads of the session: a task's input, and the documents that say which conversation it serves. */
export interface ActivityReader {
  input(id: TaskId, context: Context): Promise<unknown>;
  workItemConversation(key: string, context: Context): Promise<number | undefined>;
  subagentConversation(
    parent: ConversationId,
    id: string,
    context: Context,
  ): Promise<number | undefined>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The conversation a task works for, when the engine files it under another: a work item's run task and a triage
 * under the main conversation, a subagent's tasks under the one that spawned it. Undefined for any other task.
 */
const subjectOf = async (
  node: TaskGraphNode,
  read: ActivityReader,
  context: Context,
): Promise<number | undefined> => {
  switch (node.kind) {
    case WORK_ITEM_RUN_KIND: {
      const input = await read.input(node.id, context);
      return isRecord(input)
        ? read.workItemConversation(keyOf(input as RunInput), context)
        : undefined;
    }
    case TRIAGE_KIND: {
      const input = await read.input(node.id, context);
      return isRecord(input) && typeof input.conversationId === "number"
        ? input.conversationId
        : undefined;
    }
    case SUBAGENT_RUN_KIND:
    case SUBAGENT_FLUSH_KIND: {
      const input = await read.input(node.id, context);
      return isRecord(input) && typeof input.id === "string"
        ? read.subagentConversation(node.conversationId, input.id, context)
        : undefined;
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
  readonly #subjects = new Map<number, number | undefined>();

  readonly #read: ActivityReader;
  readonly #context: Context;

  constructor(read: ActivityReader, context: Context) {
    this.#read = read;
    this.#context = context;
  }

  async tag(graph: TaskGraph): Promise<ActivityGraph> {
    const live = new Set(Object.values(graph.tasks).map(({ id }) => id as number));
    for (const id of this.#subjects.keys()) if (!live.has(id)) this.#subjects.delete(id);
    const tasks: Record<string, ActivityTask> = {};
    for (const [key, node] of Object.entries(graph.tasks)) {
      if (!this.#subjects.has(node.id)) {
        this.#subjects.set(node.id, await subjectOf(node, this.#read, this.#context));
      }
      const subject = this.#subjects.get(node.id);
      tasks[key] =
        subject === undefined || subject === node.conversationId ? node : { ...node, subject };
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
  subagentConversation: async (parent, id, context) =>
    (await harness.snapshot(Subagents, parent, context))?.agents[id]?.conversationId,
});
