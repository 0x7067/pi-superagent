import type { AssistantMessage } from "@earendil-works/pi-ai";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  AssistantEntry,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  section,
  type SettledSubmissionRecord,
  type TaskId,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import type { WorkerCoding } from "./coding.ts";
import { guardExtension } from "./guard.ts";
import type { SpendGate } from "./model-spend.ts";
import type { SandboxKind, SandboxProvider } from "./sandbox/port.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { waitForSubmissionCheckpoint } from "@earendil-works/pi-durable";
import { TASK_KIND } from "./protocol.ts";

export const REPORT_TOOL_NAME = "report_to_parent";

/** A progress report reaches the main agent at most this often per subagent; the newest held one wins. */
export const PROGRESS_THROTTLE_MS = 60_000;
/** The final result the main agent receives is cut to this many characters; the transcript keeps the rest. */
export const RESULT_MAX_CHARS = 2000;
const REPORT_MAX_CHARS = 500;
const LOG_DEFAULT_CHARS = 4000;
const LOG_MAX_CHARS = 20_000;

export type ModelRef = { readonly provider: string; readonly modelId: string };

export type ReportStatus = "progress" | "blocked" | "ready" | "failed" | "dropped";
export type SubagentState = "queued" | "running" | "done" | "failed" | "stopped";

export type Report = {
  status: ReportStatus;
  summary: string;
  question?: string;
  at: number;
  /** The tool call that sent it, so a rerun of the call records it once. */
  byTask: TaskId;
};

type SubagentBase = {
  id: string;
  label: string;
  task: string;
  conversationId: ConversationId;
  sandboxId: string;
  reports: Report[];
  /** The tool call that spawned it, so a rerun of the call finds it instead of spawning another. */
  spawnedBy: TaskId;
  lastProgressAt: number;
  /**
   * Present while a flush task waits for the throttle window to pass; `held` is the newest progress report it will
   * deliver, absent once a later report went out on its own.
   */
  flush?: { held?: Report };
};

/** Where a subagent is in its life: a finished one carries its result, a failed one its error. */
export type SubagentOutcome =
  | { state: "queued" }
  | { state: "running" }
  | { state: "done"; result: string }
  | { state: "failed"; error: string }
  | { state: "stopped" };

export type SubagentRecord = SubagentBase & SubagentOutcome;

/** The record in a new state, with nothing kept from the state it leaves. */
const moved = (record: SubagentRecord, outcome: SubagentOutcome): SubagentRecord => ({
  id: record.id,
  label: record.label,
  task: record.task,
  conversationId: record.conversationId,
  sandboxId: record.sandboxId,
  reports: record.reports,
  spawnedBy: record.spawnedBy,
  lastProgressAt: record.lastProgressAt,
  ...(record.flush === undefined ? {} : { flush: record.flush }),
  ...outcome,
});

/**
 * Stops every subagent a conversation started that is still queued or running, and names their conversations so the
 * caller can abort them: what removing a chat needs, and what `subagent_stop` does one id at a time from the chat
 * itself. The records are marked here; the caller aborting each conversation is what frees its slot and its sandbox.
 */
export async function stopRunningSubagents(
  tx: Tx,
  parent: ConversationId,
): Promise<ConversationId[]> {
  const { agents } = await tx.doc(Subagents, parent);
  const stopped: ConversationId[] = [];
  for (const [id, record] of Object.entries(agents)) {
    if (record.state !== "queued" && record.state !== "running") continue;
    agents[id] = moved(record, { state: "stopped" });
    stopped.push(record.conversationId);
  }
  return stopped;
}

/** A record as version 1 stored it: the state, with a result, an error and the flush in optional fields. */
type StoredSubagentV1 = SubagentBase & {
  state: SubagentState;
  result?: string;
  error?: string;
  heldProgress?: Report;
  flushing?: true;
};

const subagentFromV1 = (stored: StoredSubagentV1): SubagentRecord => {
  const { state, result, error, heldProgress, flushing, flush: _flush, ...base } = stored;
  const outcome: SubagentOutcome =
    state === "done"
      ? { state, result: result ?? "" }
      : state === "failed"
        ? { state, error: error ?? "unknown error" }
        : { state };
  // A held report without a waiting flush was never written; the flush is what delivers it.
  return {
    ...base,
    ...(flushing === true
      ? { flush: heldProgress === undefined ? {} : { held: heldProgress } }
      : {}),
    ...outcome,
  };
};

type SubagentsState = { count: number; agents: Record<string, SubagentRecord> };

/** The main conversation's subagents. */
export const Subagents = defineDoc<SubagentsState>({
  kind: "app.subagents",
  version: 2,
  // Version 2 keeps a result only on a finished subagent and an error only on a failed one, and the flush in one field.
  migrate: (value, fromVersion): SubagentsState => {
    // The stored value is untyped JSON; version 1 differs from SubagentsState only in its records.
    const stored = value as unknown as { count: number; agents: Record<string, StoredSubagentV1> };
    if (fromVersion >= 2) return stored as unknown as SubagentsState;
    return {
      count: stored.count,
      agents: Object.fromEntries(
        Object.entries(stored.agents).map(([id, record]) => [id, subagentFromV1(record)]),
      ),
    };
  },
  scope: "conversation",
  history: "latest",
  // A fork of the main conversation starts without subagents.
  fork: "initial",
  initial: () => ({ count: 0, agents: {} }),
  checkpointWhen: () => false,
});

/** On a subagent's conversation: who it reports to. */
export const SubagentLink = defineDoc<{ parent?: { conversationId: ConversationId; id: string } }>({
  kind: "app.subagent-link",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** Which sandbox a conversation's tools run in; a conversation without one has no execution environment. */
export const SandboxAssignment = defineDoc<{
  id?: string;
  /**
   * Absent or `nimbus` on every sandbox assigned now, a subagent's included. `linux` only on a conversation a retired
   * work item ran in, until the session destroys that sandbox and clears this (src/linux-erasure.ts).
   */
  kind?: SandboxKind;
  /** Set by the retired work items, whose commands got `gh` signed in as the agent; read by nothing now. */
  github?: boolean;
  /** A closed conversation keeps readable history and admits no further work. */
  historical?: true;
  /**
   * The workspace's computer (`src/computer.ts`): the session keeps it, so no task releases it, and a conversation
   * forked from one that runs on it runs on it too.
   */
  shared?: true;
}>({
  kind: "app.sandbox",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

export const CHILD_GUIDE = `You are a background subagent working for a main agent. The main agent does NOT see your transcript, tool calls or intermediate output: only what you send with ${REPORT_TOOL_NAME} and your final message.
- Call ${REPORT_TOOL_NAME} at milestones only: status "progress" after a meaningful step (not every tool call), "blocked" with one concrete question when you cannot continue without a decision, "ready" when the task is done, "failed" or "dropped" if it cannot or need not be done. Keep summaries to 1-3 sentences.
- Never ask the user questions directly; nobody is watching your session.
- You work in your own sandbox; relative paths resolve against its home directory.
- Finish with a concise final answer (what you did, key findings, file paths). That final message is the result the main agent receives.`;

export const textOf = (message: AssistantMessage | undefined): string =>
  (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

const heading = (record: Pick<SubagentRecord, "id" | "label">): string =>
  `[subagent ${record.id} · ${record.label}]`;

const describe = (record: SubagentRecord): string => {
  const last = record.reports.at(-1);
  return (
    `${record.id} [${record.state}] ${record.label} · chat /chat/${record.conversationId}` +
    (last === undefined ? "" : ` · last report ${last.status}: ${last.summary}`)
  );
};

/** How hard the main agent and every worker think before they answer. */
export const THINKING_LEVEL = "high" as const;

export const BACKGROUND = { ownership: { kind: "conversation" }, background: true } as const;

/**
 * Owns a subagent's conversation and finishes at once. A background task is a boundary: the main agent's abort and
 * idle waits stop there, so the subagent outlives the turn that spawned it.
 */
export const Anchor = defineTask<null, { phase: "done" }, null>({
  name: TASK_KIND.anchor,
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type FlushState = { phase: "wait" } | { phase: "take" } | { phase: "send"; report?: string };

/** Delivers the newest held progress report once the throttle window has passed. */
const ProgressFlush = defineTask<{ id: string; at: number }, FlushState, null>({
  name: TASK_KIND.subagentFlush,
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "take" }, context),
    take: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const record = (await tx.doc(Subagents, runtime.conversationId)).agents[task.input.id];
        const held = record?.flush?.held;
        if (record !== undefined) delete record.flush;
        // A finished subagent's final result supersedes its held progress.
        if (record === undefined || held === undefined || record.state !== "running") {
          return { status: "running", checkpoint: { phase: "send" } };
        }
        record.lastProgressAt = runtime.now();
        return {
          status: "running",
          checkpoint: { phase: "send", report: `${heading(record)} progress: ${held.summary}` },
        };
      }, context);
    },
    send: async (task, runtime, context) => {
      const report = task.state.checkpoint.report;
      if (report !== undefined) {
        await note(runtime, report, `${HOST_REQUEST_PREFIX.subagentFlush}${task.id}`, context);
      }
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type Conversations = {
  readonly conversationId: ConversationId;
  now(): number;
  conversation: ToolApi["conversation"];
};
type ToolApi = Parameters<ToolRegistration["execute"]>[1];
type CallContext = Parameters<ToolRegistration["execute"]>[2];

/** Adds a report to the main agent's context without starting a turn. */
async function note(
  api: Conversations,
  report: string,
  requestId: string,
  context: CallContext,
  to: ConversationId = api.conversationId,
): Promise<void> {
  const main = await api.conversation(to, context);
  await main?.submit(
    {
      type: "write",
      requestId,
      entry: {
        kind: "app.subagent-report",
        model: [{ role: "user", content: report, timestamp: api.now() }],
      },
    },
    context,
  );
}

/** Delivers a report as input: it starts a turn when the main agent is idle, or waits for its current answer. */
export async function wake(
  api: Pick<Conversations, "conversation">,
  to: ConversationId,
  report: string,
  requestId: string,
  context: CallContext,
): Promise<void> {
  const main = await api.conversation(to, context);
  await main?.submit({ type: "input", content: report, whenBusy: "followUp", requestId }, context);
}

/** The end of a conversation's transcript: what the assistant said and which tools it called, oldest first. */
export async function transcriptTail(
  api: Pick<ToolApi, "commit">,
  conversationId: ConversationId,
  max: number,
  context: CallContext,
): Promise<string> {
  // Newest first, so the scan stops once the tail is full.
  const lines: string[] = [];
  let size = 0;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await api.commit((tx) => tx.scanEntries({ conversationId }, 50, cursor), context);
    for (const entry of page.items) {
      for (const message of [...(entry.model ?? [])].reverse()) {
        if (message.role !== "assistant") continue;
        for (const part of [...message.content].reverse()) {
          const line =
            part.type === "text"
              ? `[assistant] ${part.text}`
              : part.type === "toolCall"
                ? `[tool] ${part.name} ${truncate(JSON.stringify(part.arguments), 300)}`
                : undefined;
          if (line === undefined) continue;
          lines.push(line);
          size += line.length + 1;
        }
      }
    }
    cursor = size >= max ? undefined : page.next;
  } while (cursor !== undefined);
  const transcript = lines.reverse().join("\n");
  return transcript.length > max
    ? `…[${transcript.length - max} earlier chars omitted]\n${transcript.slice(-max)}`
    : transcript || "(empty log)";
}

export type SubagentOptions = {
  /**
   * The session's model spend: while it says the session may not spend, a subagent's turn waits for the pause instead
   * of failing — it keeps its sandbox and its task — and it resumes on the look that finds the session may spend.
   */
  readonly spend?: SpendGate;
  /** Model of a subagent that names none. */
  readonly workerModel: ModelRef;
  /** Subagents running at once; further ones queue. */
  readonly maxConcurrent: number;
  /** Prefix of every sandbox id, unique to this session. */
  readonly sessionKey: string;
  readonly sandboxes: SandboxProvider | undefined;
  /** Minimum time between progress reports delivered per subagent; default `PROGRESS_THROTTLE_MS`. */
  readonly progressThrottleMs?: number;
};

export type SubagentExtensions = {
  /** For the main agent: the `subagent_*` tools. */
  readonly parent: Extension;
  readonly parentTools: readonly ToolRegistration[];
  /** For subagents: `report_to_parent` and its rules. */
  readonly worker: Extension;
  readonly guard: Extension;
};

export function createSubagentExtensions(
  options: SubagentOptions,
  coding: WorkerCoding,
): SubagentExtensions {
  type RunInput = { id: string; message: string };
  /**
   * `attempt` counts the turns this run lost to the session's pause: a turn that was refused is settled, so the next
   * one is submitted under an id of its own, while a turn the session never started keeps the first id.
   */
  type RunState = { phase: "deliver"; attempt?: number } | { phase: "report"; report?: string };

  /** Starts the oldest queued subagent when a slot is free. */
  const promote = async (
    tx: Tx,
    agents: Record<string, SubagentRecord>,
    conversationId: ConversationId,
  ): Promise<void> => {
    const records = Object.values(agents);
    let running = records.filter((record) => record.state === "running").length;
    for (const record of records) {
      if (running >= options.maxConcurrent) return;
      if (record.state !== "queued") continue;
      agents[record.id] = moved(record, { state: "running" });
      running++;
      await tx.createTask(
        SubagentRun,
        { id: record.id, message: record.task },
        { ...BACKGROUND, conversationId },
      );
    }
  };

  /**
   * Runs one subagent to its final answer and reports it to the main agent. Each phase ends in a checkpoint and every
   * submission carries a request ID, so after a restart the subagent gets its task once and the main agent gets the
   * result once.
   */
  const SubagentRun = defineTask<RunInput, RunState, null>({
    name: TASK_KIND.subagentRun,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const attempt = (task.state.checkpoint as { attempt?: number }).attempt ?? 0;
        // The session may not spend: the subagent waits where it is, with its sandbox and its task, for the pause to
        // pass, rather than burning a turn nobody can answer.
        const waiting = options.spend?.work();
        if (waiting !== undefined) {
          return runtime.sleepUntil(waiting.until, { phase: "deliver", attempt }, context);
        }
        const registry = await runtime.snapshot(Subagents, runtime.conversationId, context);
        const record = registry?.agents[task.input.id];
        const child =
          record === undefined
            ? undefined
            : await runtime.conversation(record.conversationId, context);
        let settled: SettledSubmissionRecord | undefined;
        if (child !== undefined && record !== undefined) {
          const submission = await child.submit(
            {
              type: "input",
              content: task.input.message,
              whenBusy: "followUp",
              requestId: `${HOST_REQUEST_PREFIX.subagentRun}${task.id}${attempt === 0 ? "" : `+${attempt}`}`,
            },
            context,
          );
          settled = await waitForSubmissionCheckpoint(
            runtime,
            submission.id,
            task.state.checkpoint,
            context,
          );
          if (settled === undefined) return;
        }
        // The turn a provider refused while the session may not spend: the subagent is not failed, its task is not
        // lost, and its sandbox stays for the turn that follows the pause.
        if (settled !== undefined && settled.status !== "done") {
          const pause = options.spend?.work();
          if (pause !== undefined) {
            return runtime.sleepUntil(
              pause.until,
              { phase: "deliver", attempt: attempt + 1 },
              context,
            );
          }
        }

        await runtime.commit(async (tx) => {
          const agents = (await tx.doc(Subagents, runtime.conversationId)).agents;
          const current = agents[task.input.id];
          let report: string | undefined;
          if (current !== undefined && current.state === "running") {
            if (settled?.status === "done" && settled.type === "input") {
              const answer = await tx.entry(AssistantEntry, settled.answer);
              const result = textOf(answer?.model?.[0] as AssistantMessage | undefined);
              agents[current.id] = moved(current, { state: "done", result });
              report =
                `${heading(current)} done:\n` +
                `${truncate(result || "(no final text)", RESULT_MAX_CHARS)}\n` +
                `Full log: subagent_result id=${current.id} log=true`;
            } else {
              const error =
                settled === undefined
                  ? "subagent conversation is missing"
                  : `subagent did not answer (${settled.status})`;
              agents[current.id] = moved(current, { state: "failed", error });
              report = `${heading(current)} failed:\nerror: ${error}`;
            }
          }
          // A stopped subagent reports nothing; either way its slot is free.
          await promote(tx, agents, runtime.conversationId);
          return { status: "running", checkpoint: { phase: "report", report } };
        }, context);
      },
      report: async (task, runtime, context) => {
        const registry = await runtime.snapshot(Subagents, runtime.conversationId, context);
        const record = registry?.agents[task.input.id];
        if (record !== undefined && options.sandboxes !== undefined) {
          try {
            await options.sandboxes(record.sandboxId).destroy(`subagent ${record.id} finished`);
          } catch (error) {
            // The result still reaches the main agent; an idle sandbox costs nothing and is destroyed by its next stop.
            runtime.report(error instanceof Error ? error : new Error(String(error)));
          }
        }
        const report = task.state.checkpoint.report;
        if (report !== undefined) {
          await wake(
            runtime,
            runtime.conversationId,
            report,
            `${HOST_REQUEST_PREFIX.subagentFinal}${task.id}`,
            context,
          );
        }
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  const reportTool: ToolRegistration = {
    name: REPORT_TOOL_NAME,
    callers: ["model"],
    description:
      "Send a short milestone report to the main agent that spawned you (progress, blocked + question, ready, failed, dropped).",
    parameters: obj({
      status: oneOf(["progress", "blocked", "ready", "failed", "dropped"]),
      summary: str({ description: "1-3 sentences" }),
      question: opt(
        str({ description: "For blocked: one concrete question for the main agent/user" }),
      ),
    }),
    // A rerun finds the report this call recorded and sends it with the same request ID.
    replay: "safe",
    execute: async (args, api, context) => {
      const { status, summary, question } = args as {
        status: ReportStatus;
        summary: string;
        question?: string;
      };
      const link = await api.snapshot(SubagentLink, api.conversationId, context);
      const parent = link?.parent;
      if (parent === undefined) return text("No main agent to report to.");

      const delivery = await api.commit(async (tx) => {
        const record = (await tx.doc(Subagents, parent.conversationId)).agents[parent.id];
        if (record === undefined) return undefined;
        const existing = record.reports.find((report) => report.byTask === api.taskId);
        const report: Report = existing ?? {
          status,
          summary: truncate(summary, REPORT_MAX_CHARS),
          ...(question === undefined ? {} : { question: truncate(question, REPORT_MAX_CHARS) }),
          at: api.now(),
          byTask: api.taskId,
        };
        if (existing === undefined) record.reports.push(report);
        if (report.status !== "progress") {
          const ask = report.question === undefined ? "" : `\nQuestion for you: ${report.question}`;
          return {
            wake: report.status === "blocked",
            report: `${heading(record)} ${report.status}: ${report.summary}${ask}`,
          };
        }
        if (existing !== undefined && record.flush?.held?.byTask !== api.taskId) {
          // Already delivered, or superseded by a newer held report.
          return record.lastProgressAt === report.at
            ? { wake: false, report: `${heading(record)} progress: ${report.summary}` }
            : undefined;
        }
        const due = record.lastProgressAt + (options.progressThrottleMs ?? PROGRESS_THROTTLE_MS);
        if (report.at >= due) {
          record.lastProgressAt = report.at;
          // A report still held is older than this one: a flush that has not run yet then finds nothing to send.
          if (record.flush !== undefined) delete record.flush.held;
          return { wake: false, report: `${heading(record)} progress: ${report.summary}` };
        }
        if (record.flush !== undefined) record.flush.held = report;
        else {
          record.flush = { held: report };
          await tx.createTask(
            ProgressFlush,
            { id: record.id, at: due },
            { ...BACKGROUND, conversationId: parent.conversationId },
          );
        }
        return undefined;
      }, context);

      if (delivery !== undefined) {
        const requestId = `${HOST_REQUEST_PREFIX.subagentReport}${api.taskId}`;
        if (delivery.wake) {
          await wake(api, parent.conversationId, delivery.report, requestId, context);
        } else {
          await note(api, delivery.report, requestId, context, parent.conversationId);
        }
      }
      return text("Reported to main agent.");
    },
  };

  const worker = defineExtension({
    name: "subagent-worker",
    tools: [reportTool],
    sections: [section("subagent", () => CHILD_GUIDE, { tag: false })],
  });
  const workerAgent = coding.agent([worker, guardExtension], [reportTool]);

  const find = async (api: ToolApi, id: string, context: CallContext): Promise<SubagentRecord> => {
    const registry = await api.snapshot(Subagents, api.conversationId, context);
    const record = registry?.agents[id];
    if (record === undefined) throw new Error(`no subagent ${id}`);
    return record;
  };

  const spawnTool: ToolRegistration = {
    name: "subagent_spawn",
    description:
      "Start a background subagent (a separate agent with its own sandbox: files, shell, git, node, python) on a " +
      "self-contained task. Returns immediately; you keep working and chatting. Its milestone reports and final " +
      "result arrive later as messages: do not poll or wait. Write a complete task prompt: the subagent sees none " +
      "of this conversation. Its sandbox holds no GitHub credentials and no copy of a repository this session " +
      "serves: it cannot read a private repository, push or open a pull request, so give it only work that needs " +
      "none of that.",
    parameters: obj({
      task: str({ description: "Complete, self-contained instructions" }),
      label: opt(str({ description: "Short name shown in status" })),
      model: opt(str({ description: "Model id on the worker's provider, e.g. glm-5.3-flash" })),
    }),
    // A rerun finds the subagent this call created.
    replay: "safe",
    execute: async (args, api, context) => {
      const { task, label, model } = args as { task: string; label?: string; model?: string };
      const record = await api.commit(async (tx) => {
        const state = await tx.doc(Subagents, api.conversationId);
        const existing = Object.values(state.agents).find(
          (agent) => agent.spawnedBy === api.taskId,
        );
        if (existing !== undefined) return { ...existing };

        const id = `sa${++state.count}`;
        const anchor = await tx.createTask(Anchor, null, BACKGROUND);
        const child = await tx.createConversation({
          ownership: { kind: "task", taskId: anchor },
        });
        // The child starts as a copy of the main agent: give it the worker's model, tools and rules instead.
        await configure(tx, child.id, {
          thinkingLevel: THINKING_LEVEL,
          model:
            model === undefined
              ? options.workerModel
              : { provider: options.workerModel.provider, modelId: model },
          ...workerAgent,
          instructions: null,
        });
        const sandboxId = `${options.sessionKey}-${child.id}`;
        (await tx.doc(SandboxAssignment, child.id)).id = sandboxId;
        (await tx.doc(SubagentLink, child.id)).parent = {
          conversationId: api.conversationId,
          id,
        };
        const created: SubagentRecord = {
          id,
          label: label ?? task.slice(0, 40),
          task,
          conversationId: child.id,
          sandboxId,
          state: "queued",
          reports: [],
          spawnedBy: api.taskId,
          lastProgressAt: 0,
        };
        state.agents[id] = created;
        await promote(tx, state.agents, api.conversationId);
        return { ...state.agents[id]! };
      }, context);
      return {
        ...text(
          `Spawned ${record.id} (${record.state}). Its reports and result will arrive automatically.`,
        ),
        // A UI watching the main conversation can open the subagent's conversation from the call.
        details: { id: record.id, conversationId: record.conversationId },
      };
    },
  };

  const listTool: ToolRegistration = {
    name: "subagent_list",
    description: "List background subagents with state and latest milestone report.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, api, context) => {
      const registry = await api.snapshot(Subagents, api.conversationId, context);
      const records = Object.values(registry?.agents ?? {});
      return text(records.length === 0 ? "No subagents." : records.map(describe).join("\n"));
    },
  };

  const statusTool: ToolRegistration = {
    name: "subagent_status",
    description: "Status and all milestone reports of one subagent (no transcript).",
    parameters: obj({ id: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const record = await find(api, (args as { id: string }).id, context);
      return text(
        [
          describe(record),
          ...record.reports.map(
            (report) =>
              `- ${new Date(report.at).toISOString()} ${report.status}: ${report.summary}` +
              (report.question === undefined ? "" : ` Q: ${report.question}`),
          ),
        ].join("\n"),
      );
    },
  };

  const messageTool: ToolRegistration = {
    name: "subagent_message",
    description: "Steer a running subagent with a new instruction or an answer to its question.",
    parameters: obj({ id: str(), message: str() }),
    // The request ID makes a rerun return the first submission.
    replay: "safe",
    execute: async (args, api, context) => {
      const { id, message } = args as { id: string; message: string };
      const record = await find(api, id, context);
      if (record.state !== "running") throw new Error(`subagent ${id} is ${record.state}`);
      const child = await api.conversation(record.conversationId, context);
      if (child === undefined) throw new Error(`subagent ${id} conversation is missing`);
      await child.submit(
        {
          type: "input",
          content: message,
          whenBusy: "steer",
          requestId: `${HOST_REQUEST_PREFIX.subagentMessage}${api.taskId}`,
        },
        context,
      );
      return text(`Sent to ${id}.`);
    },
  };

  const stopTool: ToolRegistration = {
    name: "subagent_stop",
    description: "Stop a queued or running subagent.",
    parameters: obj({ id: str() }),
    // Marking a stopped subagent stopped again changes nothing, and so does aborting an idle conversation.
    replay: "safe",
    execute: async (args, api, context) => {
      const { id } = args as { id: string };
      const before = await api.commit(async (tx) => {
        const { agents } = await tx.doc(Subagents, api.conversationId);
        const record = agents[id];
        if (record === undefined) throw new Error(`no subagent ${id}`);
        const state = record.state;
        if (state === "queued" || state === "running") {
          agents[id] = moved(record, { state: "stopped" });
        }
        return { state, conversationId: record.conversationId };
      }, context);
      if (before.state !== "queued" && before.state !== "running") {
        return text(`${id} is already ${before.state}.`);
      }
      // Its run task sees the abort, frees the slot and destroys the sandbox. A queued subagent has neither.
      await (await api.conversation(before.conversationId, context))?.abort(context);
      return text(`Stopped ${id}.`);
    },
  };

  const resultTool: ToolRegistration = {
    name: "subagent_result",
    description:
      "Read a subagent's final result, or (log=true) the tail of its transcript. Output is truncated; only request " +
      "logs when you really need detail.",
    parameters: obj({
      id: str(),
      log: opt(bool()),
      maxChars: opt(
        int({ description: `default ${LOG_DEFAULT_CHARS}, max ${LOG_MAX_CHARS}`, minimum: 1 }),
      ),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const { id, log, maxChars } = args as { id: string; log?: boolean; maxChars?: number };
      const record = await find(api, id, context);
      const max = Math.min(LOG_MAX_CHARS, maxChars ?? LOG_DEFAULT_CHARS);
      if (log !== true) {
        return text(
          record.state === "done"
            ? truncate(record.result, max)
            : record.state === "failed"
              ? `${id} is failed: ${record.error}`
              : `${id} is ${record.state}`,
        );
      }
      return text(await transcriptTail(api, record.conversationId, max, context));
    },
  };

  const parentTools = [spawnTool, listTool, statusTool, messageTool, stopTool, resultTool];
  const parent = defineExtension({
    name: "subagents",
    tasks: [Anchor, SubagentRun, ProgressFlush],
    tools: parentTools,
    sections: [
      section(
        "subagents",
        () =>
          (options.sandboxes === undefined
            ? "Use subagent_spawn for independent, long or parallelizable tasks, and for anything that needs files, a " +
              "shell, git or code execution: you have no sandbox of your own. "
            : "Use subagent_spawn for independent, long or parallelizable tasks: a subagent works in a sandbox of its " +
              "own, apart from your computer, and returns its result to you. ") +
          "After subagent_spawn, do not poll subagent_list in a loop; reports and results are delivered to you as " +
          "messages starting with [subagent …].",
        { tag: false },
      ),
    ],
  });

  return { parent, parentTools, worker, guard: guardExtension };
}
