import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { GitHubPort } from "./github/client.ts";
import type { WorkItemSummary, WorkStatus } from "./protocol.ts";
import type { SuperagentConfig } from "./github/config.ts";
import { stripMention, type Trigger } from "./github/decide.ts";
import { guardExtension } from "./guard.ts";
import type { SandboxKind, SandboxPort, SandboxProvider } from "./sandbox/port.ts";
import {
  Anchor,
  BACKGROUND,
  codingExtension,
  codingTools,
  type ModelRef,
  SandboxAssignment,
  textOf,
} from "./subagents.ts";

export type { WorkStatus };

/** One request for the worker: the comment that asked, and what it asked. */
export type Job = { commentId: number; request: string; author: string };

/** The agent's work on one issue: one conversation, one sandbox, one branch, at most one pull request. */
export type WorkItem = {
  issue: number;
  title: string;
  repo: string;
  baseBranch: string;
  branch: string;
  conversationId: ConversationId;
  sandboxId: string;
  /** Absent on items opened before sandboxes had kinds: those run on Nimbus. */
  sandbox?: SandboxKind;
  status: WorkStatus;
  /** The repository is cloned and the branch exists in the sandbox. */
  prepared: boolean;
  /** The commit the branch started from. */
  baseSha?: string;
  /** The newest commit already on GitHub. */
  pushedSha?: string;
  prUrl?: string;
  error?: string;
  /** Comments already taken, so a redelivered webhook opens nothing twice. */
  handled: number[];
  /** Requests waiting for the worker, oldest first. */
  pending: Job[];
};

export type WorkItemsState = { maxConcurrent: number; items: Record<string, WorkItem> };

export const WORK_ITEMS_KIND = "app.work-items";

export const WorkItems = defineDoc<WorkItemsState>({
  kind: WORK_ITEMS_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ maxConcurrent: 1, items: {} }),
  checkpointWhen: () => false,
});

/** The work items as the chat lists them, by issue number. */
export const workItemSummaries = (items: Readonly<Record<string, WorkItem>>): WorkItemSummary[] =>
  Object.values(items)
    .map((item) => ({
      conversationId: item.conversationId,
      issue: item.issue,
      title: item.title,
      repo: item.repo,
      status: item.status,
      ...(item.prUrl === undefined ? {} : { prUrl: item.prUrl }),
    }))
    .sort((left, right) => left.issue - right.issue);

export type WorkItemDeps = {
  readonly github: GitHubPort;
  readonly sandboxes: SandboxProvider;
  readonly workerModel: ModelRef;
  /** Prefix of every sandbox id, unique to this session. */
  readonly sessionKey: string;
  /** Credentials for `git clone` and `git push`. Only commands the harness runs itself receive them. */
  readonly git: { readonly username: string; readonly token: string };
};

const REPO_DIR = "repo";
const SUMMARY_MAX_CHARS = 3000;

const tail = (text: string, max = SUMMARY_MAX_CHARS): string =>
  text.length > max ? `…${text.slice(-max)}` : text;

const marker = (kind: "result", commentId: number): string =>
  `<!-- superagent:${kind}:${commentId} -->`;

/** Posts a comment unless one with the same marker is already there, so a rerun after a crash posts once. */
async function commentOnce(
  github: GitHubPort,
  issue: number,
  mark: string,
  body: string,
): Promise<void> {
  const existing = await github.commentBodies(issue);
  if (existing.some((comment) => comment.includes(mark))) return;
  await github.comment(issue, `${body}\n\n${mark}`);
}

export function workerPrompt(item: WorkItem, job: Job): string {
  return [
    `You are pi-superagent, working unattended on GitHub repository ${item.repo}.`,
    `Work item from issue #${item.issue} ("${item.title}"), requested by @${job.author}:`,
    "",
    job.request,
    "",
    "Rules:",
    `- The repository is cloned at ./${REPO_DIR} in your sandbox, on its own branch (${item.branch}). Work there. Make the smallest change that fully satisfies the request.`,
    ...(item.sandbox === "linux"
      ? [
          "- Your sandbox is a Linux container with root and internet access. Node, Python, Go, pnpm, bun and uv are installed; `mise install` in the repository installs the versions it declares, and `mise use <tool>` or `apt-get update && apt-get install -y <package>` installs anything else. Install the project's dependencies before running its tests.",
        ]
      : []),
    "- Run the project's tests/typecheck if they exist. Commit your work with clear messages (git add + git commit). Do NOT push; the harness pushes and opens the PR.",
    "- Never touch credentials, never use sudo.",
    "- If the request is unclear or needs a human decision, make no commits and reply with one short question.",
    "- End with a 2-5 line summary of what you changed and how you verified it. That summary is posted to the PR.",
  ].join("\n");
}

export const followUpPrompt = (item: WorkItem, job: Job): string =>
  [
    `Follow-up from @${job.author} on issue #${item.issue}:`,
    "",
    job.request,
    "",
    "Same rules as before: work in the same branch, commit your work, do not push, and end with a short summary.",
  ].join("\n");

type RunState =
  | { phase: "take" }
  | { phase: "ack"; job: Job }
  | { phase: "prepare"; job: Job }
  | { phase: "run"; job: Job }
  | { phase: "publish"; job: Job; summary: string }
  | { phase: "reply"; job: Job; status: WorkStatus; message: string; error?: string };

type WorkItemState = { maxConcurrent: number; items: Record<string, WorkItem> };

export type WorkItemExtension = {
  readonly extension: Extension;
  /** Starts queued work items while slots are free. */
  promote(tx: Tx, state: WorkItemState): Promise<void>;
};

export function createWorkItemExtension(deps: WorkItemDeps | undefined): WorkItemExtension {
  const need = (): WorkItemDeps => {
    if (deps === undefined) throw new Error("GitHub is not configured for this session");
    return deps;
  };
  const redact = (text: string): string =>
    deps === undefined || deps.git.token === "" ? text : text.replaceAll(deps.git.token, "***");

  /** Runs a command the harness wrote; a failure names the command and its output, without the token. */
  const must = async (
    box: SandboxPort,
    command: string,
    options: { cwd?: string; credentials?: boolean; timeoutMs?: number } = {},
  ): Promise<string> => {
    const { git } = need();
    const result = await box.exec(command, {
      cwd: options.cwd ?? box.root,
      timeoutMs: options.timeoutMs ?? 120_000,
      ...(options.credentials === true
        ? { env: { GIT_USERNAME: git.username, GIT_TOKEN: git.token } }
        : {}),
    });
    if (result.exitCode !== 0) {
      throw new Error(
        redact(
          `${command} failed: ${result.stderr.trim() || result.stdout.trim() || result.exitCode}`,
        ),
      );
    }
    return result.stdout;
  };

  const failed = (job: Job, error: unknown): { status: "running"; checkpoint: RunState } => {
    const message = redact(error instanceof Error ? error.message : String(error));
    return {
      status: "running",
      checkpoint: {
        phase: "reply",
        job,
        status: "failed",
        error: message,
        message: `⚠️ Work item failed:\n\n\`\`\`\n${tail(message, 1500)}\n\`\`\``,
      },
    };
  };

  const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

  /**
   * Works through an issue's pending requests, one at a time: react to the comment, prepare the sandbox, run the worker, push
   * and open or update the pull request, reply. Every phase ends in a checkpoint and every outside effect is looked up
   * before it is made, so a rerun after a restart converges on one comment, one branch and one pull request.
   */
  const WorkItemRun = defineTask<{ issue: number }, RunState, null>({
    name: "app.work-item-run",
    version: 1,
    initial: () => ({ phase: "take" }),
    phases: {
      take: (task, runtime, context) =>
        runtime.commit(async (tx) => {
          const state = await tx.doc(WorkItems);
          const item = state.items[task.input.issue];
          const job = item?.status === "running" ? item.pending.shift() : undefined;
          if (item === undefined || job === undefined) {
            await promote(tx, state);
            return done;
          }
          return { status: "running", checkpoint: { phase: "ack", job } };
        }, context),

      ack: async (task, runtime, context) => {
        const { job } = task.state.checkpoint as Extract<RunState, { phase: "ack" }>;
        try {
          // A reaction on the comment that asked: seen, without adding to the thread.
          await need().github.react(job.commentId, "eyes");
        } catch (error) {
          await runtime.commit(() => failed(job, error), context);
          return;
        }
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "prepare", job } }),
          context,
        );
      },

      prepare: async (task, runtime, context) => {
        const { job } = task.state.checkpoint as Extract<RunState, { phase: "prepare" }>;
        const item = (await runtime.snapshot(WorkItems, context))?.items[task.input.issue];
        if (item === undefined) return runtime.commit(() => done, context);
        let baseSha = item.baseSha;
        if (!item.prepared) {
          try {
            const box = need().sandboxes(item.sandboxId, item.sandbox);
            const cwd = `${box.root}/${REPO_DIR}`;
            // A rerun finds the clone and the branch it already made.
            if ((await box.stat(`${cwd}/.git`)) === null) {
              if (box.git === undefined) {
                await must(box, `git clone https://github.com/${item.repo}.git ${REPO_DIR}`, {
                  credentials: true,
                  timeoutMs: 300_000,
                });
              } else {
                await box.git.clone({ repo: item.repo, branch: item.baseBranch, dir: cwd });
              }
            }
            const current = (await must(box, "git rev-parse --abbrev-ref HEAD", { cwd })).trim();
            if (current !== item.branch) {
              if (current !== item.baseBranch) {
                await must(box, `git fetch origin ${item.baseBranch}`, { cwd, credentials: true });
                await must(box, `git checkout ${item.baseBranch}`, { cwd });
              }
              await must(box, `git checkout -b ${item.branch}`, { cwd });
            }
            await must(box, `git config user.name "${need().git.username}"`, { cwd });
            await must(
              box,
              `git config user.email "${need().git.username}@users.noreply.github.com"`,
              { cwd },
            );
            baseSha ??= (await must(box, "git rev-parse HEAD", { cwd })).trim();
          } catch (error) {
            await runtime.commit(() => failed(job, error), context);
            return;
          }
        }
        await runtime.commit(async (tx) => {
          const current = (await tx.doc(WorkItems)).items[task.input.issue];
          if (current !== undefined) {
            current.prepared = true;
            if (baseSha !== undefined) current.baseSha = baseSha;
          }
          return { status: "running", checkpoint: { phase: "run", job } };
        }, context);
      },

      run: async (task, runtime, context) => {
        const { job } = task.state.checkpoint as Extract<RunState, { phase: "run" }>;
        const item = (await runtime.snapshot(WorkItems, context))?.items[task.input.issue];
        const worker =
          item === undefined ? undefined : await runtime.conversation(item.conversationId, context);
        if (item === undefined || worker === undefined) return runtime.commit(() => done, context);
        const first = item.pushedSha === undefined && item.handled[0] === job.commentId;
        const settled = await (
          await worker.submit(
            {
              type: "input",
              content: first ? workerPrompt(item, job) : followUpPrompt(item, job),
              whenBusy: "followUp",
              // One submission per comment, however often this phase reruns.
              requestId: `work-item:${job.commentId}`,
            },
            context,
          )
        ).wait(context);
        await runtime.commit(async (tx) => {
          if (settled.status !== "done" || settled.type !== "input") {
            return failed(job, `the worker did not answer (${settled.status})`);
          }
          const answer = await tx.entry(AssistantEntry, settled.answer);
          const summary = tail(textOf(answer?.model?.[0] as AssistantMessage | undefined).trim());
          return { status: "running", checkpoint: { phase: "publish", job, summary } };
        }, context);
      },

      publish: async (task, runtime, context) => {
        const { job, summary } = task.state.checkpoint as Extract<RunState, { phase: "publish" }>;
        const item = (await runtime.snapshot(WorkItems, context))?.items[task.input.issue];
        if (item === undefined) return runtime.commit(() => done, context);
        let head: string;
        let prUrl: string | undefined;
        try {
          const { github, sandboxes } = need();
          const box = sandboxes(item.sandboxId, item.sandbox);
          const cwd = `${box.root}/${REPO_DIR}`;
          head = (await must(box, "git rev-parse HEAD", { cwd })).trim();
          // No new commit: the worker has a question, or nothing to change.
          if (head === (item.pushedSha ?? item.baseSha)) {
            await runtime.commit(
              () => ({
                status: "running",
                checkpoint: {
                  phase: "reply",
                  job,
                  status: item.prUrl === undefined ? "needs-human" : "done",
                  message: `❓ I need your input:\n\n${summary}`,
                },
              }),
              context,
            );
            return;
          }
          // Pushing a pushed branch and finding an open pull request are both safe to repeat.
          if (box.git === undefined) {
            await must(box, `git push origin ${item.branch}`, { cwd, credentials: true });
          } else {
            await box.git.push({ dir: cwd, branch: item.branch });
          }
          prUrl =
            (await github.findPullRequest(item.branch)) ??
            (await github.createPullRequest({
              branch: item.branch,
              base: item.baseBranch,
              title: `[superagent] ${item.title}`.slice(0, 120),
              body:
                `Requested by @${job.author} in #${item.issue}.\n\n${summary}\n\n---\n` +
                "_Opened by pi-superagent._",
            }));
        } catch (error) {
          await runtime.commit(() => failed(job, error), context);
          return;
        }
        const updated = item.prUrl !== undefined;
        await runtime.commit(async (tx) => {
          const current = (await tx.doc(WorkItems)).items[task.input.issue];
          if (current !== undefined) {
            current.pushedSha = head;
            current.prUrl = prUrl;
          }
          return {
            status: "running",
            checkpoint: {
              phase: "reply",
              job,
              status: "done",
              message: updated ? `✅ Updated the PR: ${prUrl}\n\n${summary}` : `✅ PR: ${prUrl}`,
            },
          };
        }, context);
      },

      reply: async (task, runtime, context) => {
        const reply = task.state.checkpoint as Extract<RunState, { phase: "reply" }>;
        const item = (await runtime.snapshot(WorkItems, context))?.items[task.input.issue];
        if (item !== undefined && item.status !== "closed") {
          try {
            await commentOnce(
              need().github,
              task.input.issue,
              marker("result", reply.job.commentId),
              reply.message,
            );
          } catch (error) {
            // The outcome is recorded either way; the thread misses this one reply.
            runtime.report(error instanceof Error ? error : new Error(String(error)));
          }
        }
        await runtime.commit(async (tx) => {
          const state = await tx.doc(WorkItems);
          const current = state.items[task.input.issue];
          if (current === undefined || current.status === "closed") {
            await promote(tx, state);
            return done;
          }
          if (reply.error === undefined) delete current.error;
          else current.error = reply.error;
          // A request that arrived meanwhile keeps the item running; the next one starts from `take`.
          if (current.pending.length > 0)
            return { status: "running", checkpoint: { phase: "take" } };
          current.status = reply.status;
          await promote(tx, state);
          return done;
        }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  async function promote(tx: Tx, state: WorkItemState): Promise<void> {
    const items = Object.values(state.items);
    let running = items.filter((item) => item.status === "running").length;
    for (const item of items) {
      if (running >= state.maxConcurrent) return;
      if (item.status !== "queued" || item.pending.length === 0) continue;
      item.status = "running";
      running++;
      await tx.createTask(
        WorkItemRun,
        { issue: item.issue },
        { ...BACKGROUND, conversationId: ROOT_CONVERSATION_ID },
      );
    }
  }

  return { extension: defineExtension({ name: "work-items", tasks: [WorkItemRun] }), promote };
}

export type DispatchResult = "opened" | "continued" | "duplicate" | "dry-run";

/**
 * Records a triggering comment and starts work on it. One work item per issue while it is open: a later comment
 * joins its queue and reaches the same worker, which keeps its sandbox, branch and context.
 */
export async function dispatchWorkItem(
  harness: Harness,
  workItems: WorkItemExtension,
  deps: Pick<WorkItemDeps, "workerModel" | "sessionKey">,
  config: SuperagentConfig,
  trigger: Trigger,
  context: Context,
): Promise<DispatchResult> {
  // Work item tasks belong to the root conversation; make sure it exists.
  await harness.root(context);
  // A commit alone starts nothing: scheduling has to be on for the run task to be picked up.
  harness.resume();
  return harness.commit(async (tx) => {
    const state = await tx.doc(WorkItems);
    state.maxConcurrent = config.maxConcurrent;
    let item = state.items[trigger.issue];
    if (item?.handled.includes(trigger.commentId) === true) return "duplicate";

    const opened = item === undefined || item.status === "closed";
    if (item === undefined || item.status === "closed") {
      const anchor = await tx.createTask(Anchor, null, {
        ...BACKGROUND,
        conversationId: ROOT_CONVERSATION_ID,
      });
      const worker = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
      await configure(tx, worker.id, {
        model: deps.workerModel,
        extensions: [codingExtension, guardExtension],
        tools: codingTools,
        instructions: null,
      });
      const sandboxId = `${deps.sessionKey}-${worker.id}`;
      const assignment = await tx.doc(SandboxAssignment, worker.id);
      assignment.id = sandboxId;
      assignment.kind = config.sandbox;
      item = {
        issue: trigger.issue,
        title: trigger.title,
        repo: config.repo,
        baseBranch: config.baseBranch,
        branch: `superagent/${trigger.issue}`,
        conversationId: worker.id,
        sandboxId,
        sandbox: config.sandbox,
        status: "queued",
        prepared: false,
        // A reopened issue keeps the comments its closed work item took.
        handled: [...(item?.handled ?? [])],
        pending: [],
      };
      state.items[trigger.issue] = item;
      // Later changes must go through the document's draft, not the object just stored in it.
      item = state.items[trigger.issue]!;
    }
    item.handled.push(trigger.commentId);
    item.pending.push({
      commentId: trigger.commentId,
      request: stripMention(trigger.body, config.mention) || trigger.title,
      author: trigger.author,
    });
    if (config.dryRun) return "dry-run";
    // A running item takes the new request when its current one is answered.
    if (item.status !== "running") {
      item.status = "queued";
      await workItems.promote(tx, state);
    }
    return opened ? "opened" : "continued";
  }, context);
}

/** Ends an issue's work item: stops its worker and releases its sandbox. Safe to repeat. */
export async function closeWorkItem(
  harness: Harness,
  sandboxes: SandboxProvider | undefined,
  issue: number,
  context: Context,
): Promise<boolean> {
  const item = await harness.commit(async (tx) => {
    const current = (await tx.doc(WorkItems)).items[issue];
    if (current === undefined) return undefined;
    current.status = "closed";
    current.pending = [];
    return {
      conversationId: current.conversationId,
      sandboxId: current.sandboxId,
      sandbox: current.sandbox,
    };
  }, context);
  if (item === undefined) return false;
  await (await harness.conversation(item.conversationId, context))?.abort(context);
  await sandboxes?.(item.sandboxId, item.sandbox).destroy(`issue #${issue} closed`);
  return true;
}
