import type { Context } from "@earendil-works/chord/context";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  hook,
  type HookRunner,
  type JsonObject,
  NestedCallDoc,
  type TaskId,
  ToolTask,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { ApprovalRules, review } from "./approvals.ts";
import type { Outward } from "./outward.ts";
import { SKILLS_DIRECTORY } from "./skills.ts";

/**
 * Skill workflows: a skill may keep a `workflow.js` beside its `SKILL.md`, a Code Mode script that a routine or a
 * trigger naming the skill runs with no model turn. The script gets the routine's or the event's context as `input`;
 * what it returns (or prints) becomes the bot's one input, and nothing means silence. It only reads: a call that writes
 * outward, that a person would have to approve, or that is not on {@link WORKFLOW_READ_TOOLS} is refused, never parked,
 * whatever the Allow rules say. A routine's workflow may schedule a follow-up of its routine, within the follow-up caps,
 * and keep what it needs across runs with Code Mode's `store()`.
 *
 * Code Mode's store is the conversation's: a script reads it when it starts and writes the keys it stored when it ends.
 * So a bot runs one workflow at a time, a routine's and a trigger's alike: one that would start while another of the
 * bot's runs waits for it, and no run overwrites what another stored. A run that waited starts only while the workspace
 * may spend, as its host task checked before it first tried.
 */

/** The file a skill's workflow is kept in, beside its `SKILL.md`. */
export const WORKFLOW_FILE = "workflow.js";
export const workflowPath = (skill: string): string =>
  `${SKILLS_DIRECTORY}/${skill}/${WORKFLOW_FILE}`;
/** The longest script a workflow may be, as a skill's own text is bounded. */
export const MAX_WORKFLOW_CHARACTERS = 20_000;
/** A skill's name, as `save_skill` takes it. */
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/u;

/** Why `name` cannot name a skill workflow, or undefined when it can. */
export const workflowProblem = (name: string): string | undefined =>
  SKILL_NAME.test(name)
    ? undefined
    : `${JSON.stringify(name)} is not a skill's name: lowercase letters, digits and dashes`;

/**
 * The tools a workflow's script may call: tools that only read. `schedule` is here for a routine's follow-up of itself,
 * which the schedule tool allows a workflow and nothing more (src/tools.ts).
 */
export const WORKFLOW_READ_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "gh",
  "fetch_url",
  "http_request",
  "search_history",
  "search_conversations",
  "list_schedules",
  "list_triggers",
  "deployed_version",
  "schedule",
]);

/** What a workflow's run came to. */
export type WorkflowOutcome =
  | { readonly kind: "said"; readonly text: string }
  | { readonly kind: "silent" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * What starts a workflow: its source (a routine's schedule id, a trigger's run), the skill, the script's input, and the
 * host task's checkpoint it resumes at once the bot's run before it has ended, or the workspace may spend again.
 */
export type WorkflowRun<S> = {
  /** Unique per run and free of `/`: it names the run's calls, so a call can tell which run it belongs to. */
  readonly source: string;
  readonly skill: string;
  readonly input: JsonObject;
  readonly resume: S;
};

/**
 * The host task holds its run back, at `checkpoint`: it waits until the bot's workflows already running have ended, or
 * sleeps until the workspace may spend again.
 */
type HoldRun<S> =
  | {
      readonly status: "waiting";
      readonly on: readonly TaskId[];
      readonly policy: "allSettled";
      readonly checkpoint: S;
    }
  | { readonly status: "sleeping"; readonly until: number; readonly checkpoint: S };

/**
 * The session's work gate, as a host task's hooks hold it (src/chat.ts): undefined when the workspace may spend, else
 * until when it may not.
 */
export type WorkGateHooks = {
  readonly due?: () => { readonly until: number } | undefined;
};

/** Until when the work gate holds a host task's work back, the latest any `due` hook says; undefined to go now. */
export async function workGate(hooks: HookRunner<WorkGateHooks>): Promise<number | undefined> {
  let until: number | undefined;
  await hooks.each("due", (due) => {
    const wait = due();
    if (wait !== undefined) until = Math.max(until ?? wait.until, wait.until);
  });
  return until;
}

/** The parts of a host task's runtime a workflow runs through. */
export type WorkflowRuntime<S> = {
  readonly taskId: TaskId;
  readonly conversationId: ConversationId;
  readonly hooks: HookRunner<WorkGateHooks>;
  commit(change: (tx: Tx) => Promise<HoldRun<S> | undefined>, context: Context): Promise<void>;
  env(context: Context): Promise<ExecutionEnv | undefined>;
  waitForTask(id: TaskId, context: Context): Promise<unknown>;
};

/**
 * The scripts of the bot's workflows that were started, in the order they started: those still live keep the next one
 * from starting. One whose task ended is dropped by the next start that looks. Conversation scope, as Code Mode's store.
 */
export const RunningWorkflows = defineDoc<{ scripts: number[] }>({
  kind: "app.running-workflows",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ scripts: [] }),
  checkpointWhen: () => false,
});

const MAX_REASON_CHARACTERS = 500;
const shorten = (text: string, limit = MAX_REASON_CHARACTERS): string =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

type WorkflowFile =
  | { readonly kind: "code"; readonly path: string; readonly code: string }
  | { readonly kind: "missing" | "failed"; readonly path: string; readonly reason: string };

/** Read a skill's workflow under its shared size limit. A missing script is distinct from one that cannot be used. */
export async function readWorkflow(
  env: ExecutionEnv | undefined,
  skill: string,
  context: Context,
  readErrorLimit = Infinity,
): Promise<WorkflowFile> {
  const path = workflowPath(skill);
  if (env === undefined)
    return { kind: "missing", path, reason: "this conversation has no computer" };
  const file = await env.readTextFile(path, context);
  if (!file.ok)
    return {
      kind: file.error.code === "not_found" ? "missing" : "failed",
      path,
      reason: `the computer could not read ${path}: ${shorten(file.error.message, readErrorLimit)}`,
    };
  if (file.value.length > MAX_WORKFLOW_CHARACTERS)
    return {
      kind: "failed",
      path,
      reason: `${path} is longer than ${MAX_WORKFLOW_CHARACTERS} characters`,
    };
  return { kind: "code", path, code: file.value };
}

/**
 * Runs a skill's workflow for the host task, once: a rerun of the host task's phase finds the run it started and reads
 * its result again. Waits for the script to end. `"waiting"` when another of the bot's workflows is running, or the
 * workspace may not spend: the host task now waits for the one or sleeps through the other, to resume at `run.resume`,
 * and its phase returns at once.
 */
export async function runWorkflow<S>(
  runtime: WorkflowRuntime<S>,
  run: WorkflowRun<S>,
  context: Context,
): Promise<WorkflowOutcome | "waiting"> {
  let started = await readRun(runtime, context);
  if (started === undefined) {
    const env = await runtime.env(context);
    const file = await readWorkflow(env, run.skill, context, MAX_REASON_CHARACTERS);
    if (file.kind !== "code") return { kind: "failed", reason: file.reason };
    const code = withInput(file.code, run.input);
    // Read again at each try: a run that waited its turn may find the workspace paused since its host task checked.
    const paused = await workGate(runtime.hooks);
    if ((await startRun(runtime, run.source, code, run.resume, paused, context)) === "waiting")
      return "waiting";
    started = await readRun(runtime, context);
  }
  if (started?.taskId === undefined)
    return { kind: "failed", reason: "the workflow did not start" };
  if (started.result === undefined) {
    await runtime.waitForTask(started.taskId, context);
    started = await readRun(runtime, context);
  }
  return outcomeOf(started?.result);
}

/**
 * The script with its input bound to `input`, on its first line of code so the script's line numbers stay its own: after
 * the `// @options` line Code Mode reads first, when it has one.
 */
function withInput(code: string, input: JsonObject): string {
  const binding = `const input = ${JSON.stringify(input)}; `;
  const lines = code.split("\n");
  const at = /^\s*\/\/\s*@options:/u.test(lines[0] ?? "") ? 1 : 0;
  lines[at] = binding + (lines[at] ?? "");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// The adapter: every use of pi-durable 1.6.0 off its public contract is below, each marked with what replaces it.
// ---------------------------------------------------------------------------------------------------------------------

/** The name of the hidden tool a workflow's script runs as. */
export const WORKFLOW_TOOL_NAME = "run_workflow";
const CALL_PREFIX = "workflow:";
/** The key of the run's call among the host task's nested calls: a host task runs one workflow. */
const RUN_KEY = "run";

/** The source of the workflow a call belongs to, the run's own call or any call its script makes; else undefined. */
export function workflowSource(callId: string): string | undefined {
  if (!callId.startsWith(CALL_PREFIX)) return undefined;
  const end = callId.indexOf("/");
  return end === -1 ? undefined : callId.slice(CALL_PREFIX.length, end);
}

type RunRecord = { readonly taskId?: TaskId; readonly result?: NestedResult };
export type NestedResult = {
  readonly structuredOutput?: unknown;
  readonly isError?: boolean;
  readonly diagnostics?: readonly { readonly message?: string }[];
};

/** The host task's run, as its nested call index holds it: a plain copy, read through a commit that changes nothing. */
async function readRun<S>(
  runtime: WorkflowRuntime<S>,
  context: Context,
): Promise<RunRecord | undefined> {
  let found: RunRecord | undefined;
  await runtime.commit(async (tx) => {
    const state = await tx.doc(NestedCallDoc, runtime.taskId, RUN_KEY, null);
    if (state.taskId !== undefined)
      found = JSON.parse(
        JSON.stringify({ taskId: state.taskId, result: state.result }),
      ) as RunRecord;
    return undefined;
  }, context);
  return found;
}

/**
 * Starts the script as a nested call of the host task, unless a script of another of the bot's workflows is live, or
 * the workspace may not spend until `paused`: then the host task waits for every such script to end, or sleeps until
 * `paused`, and resumes at `resume`.
 *
 * WORKAROUND(pi-durable 1.6.0): a task's runtime has no `executeTool`, so this forges the nested ToolTask under the host
 * task and writes the NestedCallDoc index entry ToolTask's own `executeTool` writes, in the same commit, so the call
 * settles into the host task's index — replace with TaskRuntime.executeTool (primitive 1).
 */
async function startRun<S>(
  runtime: WorkflowRuntime<S>,
  source: string,
  code: string,
  resume: S,
  paused: number | undefined,
  context: Context,
): Promise<"started" | "waiting"> {
  const parentCallId = `${CALL_PREFIX}${source}`;
  let waits = false;
  await runtime.commit(async (tx) => {
    const state = await tx.doc(NestedCallDoc, runtime.taskId, RUN_KEY, null);
    if (state.taskId !== undefined) return undefined;
    // The tasks are read before the commit writes anything.
    const running = await tx.doc(RunningWorkflows, runtime.conversationId);
    const live: TaskId[] = [];
    for (const script of running.scripts) {
      const task = await tx.task(script as TaskId);
      if (task !== undefined && task.state.status !== "terminal") live.push(task.id);
    }
    running.scripts = live.map(Number);
    if (live.length > 0) {
      waits = true;
      return { status: "waiting", on: live, policy: "allSettled", checkpoint: resume };
    }
    if (paused !== undefined) {
      waits = true;
      return { status: "sleeping", until: paused, checkpoint: resume };
    }
    state.kind = "nested";
    state.taskId = await tx.createTask(
      ToolTask,
      {
        kind: "nested",
        parent: runtime.taskId,
        parentCallId,
        key: RUN_KEY,
        call: {
          type: "toolCall",
          id: `${parentCallId}/${RUN_KEY}`,
          name: WORKFLOW_TOOL_NAME,
          arguments: { code },
        },
      },
      { ownership: { kind: "task", taskId: runtime.taskId } },
    );
    running.scripts.push(Number(state.taskId));
    return undefined;
  }, context);
  return waits ? "waiting" : "started";
}

/**
 * What the script came to.
 *
 * WORKAROUND(pi-durable 1.6.0): Code Mode answers only formatted text, a "Script completed" or "Script failed" header and
 * then the output, so the outcome is read back from that text — replace with a structured Code Mode result (primitive 3).
 */
export function outcomeOf(result: NestedResult | undefined): WorkflowOutcome {
  if (result === undefined)
    return { kind: "failed", reason: "the workflow ended without a result" };
  const output = result.structuredOutput;
  const texts =
    typeof output === "string"
      ? [output]
      : Array.isArray(output)
        ? output.flatMap((item: unknown) =>
            typeof item === "object" &&
            item !== null &&
            (item as { type?: unknown }).type === "text" &&
            typeof (item as { text?: unknown }).text === "string"
              ? [(item as { text: string }).text]
              : [],
          )
        : [];
  const [header = "", ...rest] = texts;
  // The header's own lines; the Harness, cutting a result to its limits, joins the output into the header's block.
  const own = /^Script (?:completed|failed)\n(?:Wall time [^\n]*\n)?(?:Output:\n)?/u.exec(header);
  const body = [header.slice(own?.[0].length ?? 0), ...rest].join("\n").trim();
  if (own === null) {
    // The Harness wrote the result itself: the call was blocked, unavailable or interrupted.
    const said = (result.diagnostics ?? []).flatMap(({ message }) => (message ? [message] : []));
    return {
      kind: "failed",
      reason: shorten(said.join("; ") || body || "the workflow did not run"),
    };
  }
  if (result.isError === true || header.startsWith("Script failed"))
    return {
      kind: "failed",
      reason: shorten(body.replace(/^[\s\S]*?Script error:\n/u, "") || body),
    };
  return body === "" ? { kind: "silent" } : { kind: "said", text: body };
}

/**
 * The workflows extension: the hidden tool a workflow runs as, and the hook that keeps a workflow read-only. Selected
 * before the approvals gate, so its refusal comes first and no Allow rule lets a write through.
 *
 * WORKAROUND(pi-durable 1.6.0): Code Mode runs only as a tool, so the script runs as a hidden callable wrapper of
 * `createCodemodeTool` (deferred, so the Code Mode prompt never lists it), refused by the hook below to any call but a
 * routine's or trigger's run — replace with a host-run Code Mode primitive that takes the host's code (primitive 2).
 */
export function createWorkflows(options: {
  readonly sandbox: CodemodeSandboxBase;
  /** The outward tools the approvals gate knows, `OUTWARD`'s and the connectors'. */
  readonly outward: Outward;
}): { readonly extension: ReturnType<typeof defineExtension>; readonly tool: ToolRegistration } {
  const tool: ToolRegistration = {
    ...createCodemodeTool({ sandbox: options.sandbox, models: false }),
    name: WORKFLOW_TOOL_NAME,
    description: "Runs a skill's workflow script.",
    callers: ["tools"],
    deferred: true,
  };
  const readOnly = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      if (call.name === WORKFLOW_TOOL_NAME) {
        const parent = call.parent?.callId;
        const ownRun =
          parent !== undefined &&
          !parent.includes("/") &&
          workflowSource(`${parent}/`) !== undefined &&
          call.id === `${parent}/${RUN_KEY}`;
        return ownRun
          ? undefined
          : { block: "Only a routine or a trigger runs a skill's workflow." };
      }
      if (workflowSource(call.id) === undefined) return undefined;
      const refused = `A skill's workflow only reads, so it may not call ${call.name}`;
      if (!WORKFLOW_READ_TOOLS.has(call.name))
        return {
          block: `${refused}. It may call ${[...WORKFLOW_READ_TOOLS].join(", ")}; return what you found instead.`,
        };
      // An outward write, or one an Ask first rule covers, is refused whatever the Allow rules or Auto Review say.
      const state = await api.snapshot(ApprovalRules, context);
      const rules = { rules: state?.rules ?? [], next: state?.next ?? 1 };
      if (
        review({ name: call.name, arguments: call.arguments }, rules, options.outward) !== undefined
      )
        return {
          block: `${refused} this way: the call writes or needs a person's approval. Return what you found instead.`,
        };
      return undefined;
    },
  });
  const extension = defineExtension({ name: "skill-workflows", tools: [tool], hooks: [readOnly] });
  return { extension, tool };
}
