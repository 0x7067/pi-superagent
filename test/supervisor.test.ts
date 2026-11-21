import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type TaskInspection,
} from "@earendil-works/pi-durable";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import type { GitHubPort, PullRequest } from "../src/github/client.ts";
import { DeliverScheduledInstruction, type ScheduledInstruction } from "../src/schedule.ts";
import {
  SUPERVISOR_INTERVAL_MS,
  Supervision,
  createSupervisorExtension,
  staleRecord,
  stoppedChainReport,
  stoppedWatchingReport,
} from "../src/supervisor.ts";
import type { WorkItem, WorkItemsState } from "../src/workitems.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { WorkItems } from "../src/workitems.ts";
import { TASK_KIND } from "../src/protocol.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

const unused = async (): Promise<never> => {
  throw new Error("unused in this test");
};

/** The supervisor tasks the session keeps live, as the next look's arm. */
async function supervisorTasks(harness: Harness): Promise<TaskInspection[]> {
  return (await harness.inspect(context)).tasks.filter(
    (task) => task.record.kind === TASK_KIND.supervisor,
  );
}

/** The one supervisor task the session keeps, once it is asleep and armed. */
async function supervisorTask(harness: Harness): Promise<TaskInspection> {
  await drain(harness);
  const [armed] = await supervisorTasks(harness);
  if (armed?.state.kind !== "sleeping") throw new Error("the session's supervisor is not armed");
  return armed;
}

/** GitHub as the supervisor sees it: the pull requests it reads, and the reads it costs. */
class FakeGitHub implements GitHubPort {
  readonly pulls = new Map<number, PullRequest>();
  /** The file every decision reads; a file that only records work starts nothing, which this suite wants. */
  config = 'repo: acme/widgets\nmention: "@widget-bot"\nallow: [alice]\nrecord: true\n';
  diff = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n-colour\n+color\n";
  /** Every request the supervisor made of GitHub, which is what an idle and a busy hour cost. */
  reads = 0;
  readFile: GitHubPort["readFile"] = async () => {
    this.reads++;
    return this.config;
  };
  /**
   * Reads a pull request as the real client does: two requests to GitHub, one for the pull request and one for the
   * checks of its head, which is what an hour of looks costs ({\@link FakeGitHub.reads} counts requests, not calls).
   */
  pullRequest: GitHubPort["pullRequest"] = async (number) => {
    this.reads += 2;
    return this.pulls.get(number) ?? null;
  };
  /** The diffs read: the supervisor never reads one, because the delivery policy's turn judges the change. */
  diffs = 0;
  pullRequestDiff: GitHubPort["pullRequestDiff"] = async () => {
    this.reads++;
    this.diffs++;
    return this.diff;
  };
  threadMessages = unused;
  comments = unused;
  comment = unused;
  editComment = unused;
  branchHead = unused;
  findPullRequest = unused;
  createPullRequest = unused;
  markReady = unused;
  markDraft = unused;
  disableAutoMerge = unused;
  issueTitle = unused;
  issue = unused;
  closePullRequest = unused;
  reopenPullRequest = unused;
  canWrite = unused;
  editPullRequestBody = unused;
  reviewThread = unused;
  replyToReviewComment = unused;
  resolveReviewThread = unused;
  /** The CI reads the deploy tool makes, which the supervisor's own alarm never does. */
  workflowRuns = unused;
  runJobs = unused;
  jobLog = unused;
  checkRuns = unused;
  /**
   * The base branch as GitHub holds it: what each commit contains, itself and every commit before it. Empty until a
   * test places a branch here, so a commit nobody placed is one GitHub does not hold, as its comparison refuses it.
   */
  history = new Map<string, string[]>();
  /** Whether `part` is the start of `whole`: one commit's ancestry contains the other's, or they are the same. */
  private static starts(whole: readonly string[], part: readonly string[]): boolean {
    return part.every((sha, index) => whole[index] === sha);
  }
  /**
   * The comparison the deploy watch reads through the session's gh path: GitHub's own status and how far apart the
   * two lines stand, or a refusal for a commit GitHub does not hold. Any other read is one this suite never makes.
   */
  api: GitHubPort["api"] = async (path) => {
    this.reads++;
    const found = /\/compare\/([^/?]+)\.\.\.([^/?]+)/.exec(path);
    if (found === null) throw new Error(`unscripted read of ${path}`);
    const base = this.history.get(found[1]!);
    const head = this.history.get(found[2]!);
    if (base === undefined || head === undefined) {
      const message = JSON.stringify({ message: "Not Found" });
      return { status: 404, body: message };
    }
    const answer = FakeGitHub.starts(head, base)
      ? { status: "ahead", ahead_by: head.length - base.length, behind_by: 0 }
      : FakeGitHub.starts(base, head)
        ? { status: "behind", ahead_by: 0, behind_by: base.length - head.length }
        : { status: "diverged", ahead_by: base.length, behind_by: head.length };
    return { status: 200, body: JSON.stringify(answer) };
  };
  /**
   * Places the base branch, one line per argument, each oldest first: `branch(["a", "b"], ["c"])` makes `a` an
   * ancestor of `b`, and `c` a commit of a line that contains neither.
   */
  branch(...lines: ReadonlyArray<readonly string[]>): void {
    this.history = new Map(
      lines.flatMap((line) => line.map((sha, index) => [sha, line.slice(0, index + 1)] as const)),
    );
  }
  /** The branch comparison the deploy watch used to read directly; the watch reads `api` now. */
  compareCommits = unused;
  user = unused;
  /** The merge the item asks GitHub for itself, which this suite's supervisor never reaches. */
  mergePullRequest = unused;
  /** The review state a merge decision reads: nothing is outstanding unless a test says so. */
  pullReview: GitHubPort["pullReview"] = async (number) => {
    this.reads++;
    return {
      reviewRequired: false,
      changesRequested: false,
      paths: [...(this.pulls.get(number) === undefined ? [] : ["src/workitems.ts"])],
    };
  };
}

/** A work item as the session stores it, with what each test says about it. */
const item = (overrides: Partial<WorkItem> = {}): WorkItem => ({
  issue: 7,
  title: "A change",
  repo: "acme/widgets",
  baseBranch: "main",
  branch: "superagent/chat-7",
  conversationId: 3 as ConversationId,
  sandboxId: "sandbox-3",
  status: "done",
  prepared: true,
  pending: [],
  handled: [],
  prUrl: "https://github.com/acme/widgets/pull/1",
  prReady: true,
  ...overrides,
});

/** A pull request as GitHub reports it: open, green and small unless a test says otherwise. */
const pull = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  title: "A change",
  body: "",
  state: "open",
  branch: "superagent/chat-7",
  head: "head0000001",
  mergeable: true,
  additions: 4,
  deletions: 3,
  files: 1,
  checks: [{ name: "test", result: "success" }],
  ...overrides,
});

/** One session as this suite drives it: a Harness, the session's agent, and the conversations a look writes to. */
async function open(github: FakeGitHub, deployed = "", clock: () => number = () => NOW) {
  let harness: Harness | undefined;
  /** The commit production's build carries now, as the next deploy replaces it. */
  let tag = deployed;
  let turns = 0;
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 400 }, () => () => {
      turns++;
      return fauxAssistantMessage([fauxText("Noted.")]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "supervisor-test",
    sandboxes: sandboxes.provider,
    // The supervisor's deploy watch reads the comparison against this repository through the session's gh path.
    repo: "acme/widgets",
    workItems: { github, git: { username: "widget-bot", token: "token" } },
    deployedVersion: () => tag,
    harness: () => harness,
  });
  const session = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: clock },
    context,
  );
  harness = session;
  await session.root(context);
  // The item's worker conversation, where a hand-back reaches the worker.
  const worker = await session.createConversation({ ownership: { kind: "ownerless" } }, context);
  const put = (state: WorkItemsState) =>
    session.commit(async (tx) => {
      const doc = await tx.doc(WorkItems);
      // Each item's worker is the conversation this session opened for it.
      doc.items = Object.fromEntries(
        Object.entries(state.items).map(([key, each]) => [
          key,
          { ...each, conversationId: worker.id },
        ]),
      );
    }, context);
  const read = async () => (await session.snapshot(WorkItems, context)) ?? { items: {} };
  return {
    session,
    agent,
    worker: worker.id,
    turns: () => turns,
    put,
    read,
    async supervise(now = NOW) {
      return agent.supervisor.supervise(session, now, context);
    },
    sandboxes,
    /** A second look by a freshly built supervisor, as a restarted instance makes it: the storage is the same. */
    async superviseAgain(now = NOW) {
      const restarted = createSupervisorExtension({
        workItems: agent.workItems,
        harness: () => session,
      });
      return restarted.supervise(session, now, context);
    },
    sent: (conversationId: ConversationId, requestId: string) =>
      session.commit((tx) => tx.submissionByRequest(conversationId, requestId), context),
    supervision: () => session.snapshot(Supervision, context),
    async close() {
      await session.close(context);
    },
  };
}

/** One item with its pull request, in the state a test needs. */
const seeded = (state: WorkItemsState, overrides: Partial<WorkItem> = {}): WorkItemsState => ({
  items: { "7": item({ ...overrides }) },
});

/** The text of a message as a person reads it, whatever shape its content has. */
const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** What the main conversation holds as the text of its user lines, oldest first: what a person was told. */
async function heard(session: Awaited<ReturnType<typeof open>>): Promise<string[]> {
  const page = await session.session.commit(
    (tx) => tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 200),
    context,
  );
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map((message) => textOf(message));
}

describe("the session's supervisor", () => {
  it("corrects the record of an ended item that still reports a failure or a wait it no longer has", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      await session.put(
        seeded(
          { items: {} },
          {
            status: "closed",
            merged: true,
            summary: "BLOCKED: the checks never came back.",
            error: "the checks never came back",
            held: true,
          },
        ),
      );
      expect(staleRecord((await session.read()).items["7"]!)).toBe(true);
      const first = await session.supervise();
      expect(first.acted).toEqual(["corrected the record of #7"]);
      expect((await session.read()).items["7"]).toMatchObject({
        status: "closed",
        summary: "Merged: https://github.com/acme/widgets/pull/1",
      });
      expect((await session.read()).items["7"]!.error).toBeUndefined();
      expect((await session.read()).items["7"]!.held).toBeUndefined();

      // The corrected record is no stale condition, so the next look corrects nothing.
      expect((await session.superviseAgain(NOW + MINUTE)).acted).toEqual([]);

      // A summary that already reads as the end still hides a failure the record kept: both flags go, once.
      await session.put(
        seeded(
          { items: {} },
          {
            status: "closed",
            summary: "Closed.",
            error: "the checks never came back",
            held: true,
          },
        ),
      );
      expect(staleRecord((await session.read()).items["7"]!)).toBe(true);
      expect((await session.supervise(NOW + 2 * MINUTE)).acted).toEqual([
        "corrected the record of #7",
      ]);
      expect((await session.read()).items["7"]!.error).toBeUndefined();
      expect((await session.read()).items["7"]!.held).toBeUndefined();
      expect((await session.read()).items["7"]!.summary).toBe("Closed.");

      // A dropped item keeps no wait either: the person who stopped it is the one who ends it.
      await session.put(
        seeded(
          { items: {} },
          {
            status: "closed",
            stopped: true,
            closedBecause: "the redesign replaced it",
            summary: "Waiting for you: the hold stands until Tuesday.",
          },
        ),
      );
      expect((await session.read()).items["7"]).toMatchObject({
        status: "closed",
        stopped: true,
        summary: "Waiting for you: the hold stands until Tuesday.",
      });
      expect(staleRecord((await session.read()).items["7"]!)).toBe(true);
      expect((await session.supervise(NOW + 2 * MINUTE)).acted).toEqual([
        "corrected the record of #7",
      ]);
      expect((await session.read()).items["7"]!.summary).toBe("Dropped by a person.");
    } finally {
      await session.close();
    }
  });

  it("cancels the later of two scheduled instructions that would do the same thing", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      const instruction = (id: string, runAt: number): ScheduledInstruction => ({
        id,
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Summarize the open pull requests for me",
        runAt,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      await session.session.commit(async (tx) => {
        for (const each of [
          instruction("schedule:early", NOW + MINUTE),
          instruction("schedule:late", NOW + 2 * MINUTE),
        ])
          await tx.createTask(DeliverScheduledInstruction, each, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          });
      }, context);
      const first = await session.supervise();
      expect(first.acted).toEqual(["cancelled schedule:late, which does what schedule:early does"]);
      const live = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => ({
          id: (record.input as ScheduledInstruction).id,
          cancelled: record.abortRequested === true,
        }));
      }, context);
      expect(live).toEqual(
        expect.arrayContaining([
          { id: "schedule:early", cancelled: false },
          { id: "schedule:late", cancelled: true },
        ]),
      );

      // The duplicate is gone, so no later look cancels anything.
      expect((await session.superviseAgain(NOW + MINUTE)).acted).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("keeps the next occurrence a recurring instruction armed for itself", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      const recurrence = { cadence: { unit: "day", interval: 1 }, timezone: "UTC" } as const;
      const source: ScheduledInstruction = {
        id: "schedule:oven",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Check the oven",
        runAt: NOW + MINUTE,
        recurrence,
      };
      // The next occurrence the source armed when it started: the same words and cadence, one day later, and it
      // follows the instruction whose run created it. A chain's own next occurrence is not a duplicate of its source.
      const successor: ScheduledInstruction = {
        id: "schedule:oven:next",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Check the oven",
        runAt: NOW + 24 * 60 * MINUTE,
        recurrence,
        from: "schedule:oven",
      };
      await session.session.commit(async (tx) => {
        for (const each of [source, successor])
          await tx.createTask(DeliverScheduledInstruction, each, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          });
      }, context);
      // Neither is cancelled, so the routine keeps itself alive without a person or a model remembering to.
      expect((await session.supervise()).acted).toEqual([]);
      const live = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => ({
          id: (record.input as ScheduledInstruction).id,
          cancelled: record.abortRequested === true,
        }));
      }, context);
      expect(live).toEqual(
        expect.arrayContaining([
          { id: "schedule:oven", cancelled: false },
          { id: "schedule:oven:next", cancelled: false },
        ]),
      );
    } finally {
      await session.close();
    }
  });

  it("keeps two one-off reminders with the same words when they are due at different times", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      await session.session.commit(async (tx) => {
        for (const each of [
          { id: "schedule:noon", instruction: "Check the oven", runAt: NOW + 60 * MINUTE },
          { id: "schedule:six", instruction: "Check the oven", runAt: NOW + 8 * 60 * MINUTE },
        ])
          await tx.createTask(
            DeliverScheduledInstruction,
            { conversationId: ROOT_CONVERSATION_ID, ...each },
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          );
      }, context);
      // Different deadlines, so they do different jobs: both wait.
      expect((await session.supervise()).acted).toEqual([]);
      const waiting = await session.session.commit(async (tx) => {
        const page = await tx.scanTasks({ kind: TASK_KIND.scheduledDelivery }, 10, undefined);
        return page.items.map((record) => (record.input as ScheduledInstruction).id).sort();
      }, context);
      expect(waiting).toEqual(["schedule:noon", "schedule:six"]);
    } finally {
      await session.close();
    }
  });

  it("says and stores nothing while the session's work is healthy, and reads nothing of GitHub", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull());
    const session = await open(github);
    try {
      // A resting item with an open pull request: its pull request is a person's to watch, not the supervisor's.
      await session.put(seeded({ items: {} }));
      const first = await session.supervise();
      expect(first).toMatchObject({ acted: [], woke: [], watched: 0 });
      expect(github.reads).toBe(0);
      expect(await session.supervision()).toBeUndefined();
      expect(session.turns()).toBe(0);
      expect((await session.read()).items["7"]!.pending).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("arms its own next look and stays armed while nothing is watched", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      // Nothing is watched, and the session still arms its next look: a session that watches nothing must never look
      // healthy, so the heartbeat is armed whether or not there is work for it.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      const armed = await supervisorTask(session.session);
      expect(armed.record).toMatchObject({ kind: TASK_KIND.supervisor });
      expect(armed.state).toMatchObject({ kind: "sleeping", until: NOW + SUPERVISOR_INTERVAL_MS });
      // Its sleep is a deadline in the harness, so the alarm the session arms carries it across an eviction.
      expect(session.session.wake().at).toBe(NOW + SUPERVISOR_INTERVAL_MS);

      // The supervisor it armed is the session's one: another opportunity arms no second one.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      expect(await supervisorTasks(session.session)).toHaveLength(1);
      expect(github.reads).toBe(0);
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("runs its look when its deadline comes and arms its next look", async () => {
    const github = new FakeGitHub();
    let clock = NOW;
    const session = await open(github, "", () => clock);
    try {
      await session.agent.supervisor.ensure(session.session, context);
      const first = await supervisorTask(session.session);
      expect(first.state).toMatchObject({ kind: "sleeping", until: NOW + SUPERVISOR_INTERVAL_MS });

      // Its deadline arrives: the look runs with nothing watched, says nothing, and arms its next look instead of
      // ending — a heartbeat that stopped when the work did would be a session that stopped watching without saying so.
      clock = NOW + SUPERVISOR_INTERVAL_MS;
      session.session.resume();
      await drain(session.session);
      const next = await supervisorTask(session.session);
      expect(next.record.id).toBe(first.record.id);
      expect(next.state).toMatchObject({ kind: "sleeping", until: clock + SUPERVISOR_INTERVAL_MS });
      expect(session.session.wake().at).toBe(clock + SUPERVISOR_INTERVAL_MS);
      expect(github.reads).toBe(0);
      expect(session.turns()).toBe(0);
      expect(await heard(session)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("repairs a session that lost its armed wake, at the next opportunity", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      await session.agent.supervisor.ensure(session.session, context);
      const first = await supervisorTask(session.session);
      // A fault took the supervisor: nothing is armed to look at the session's work, and the session has no wake.
      await session.session.abortTask(first.record.id, context);
      await drain(session.session);
      const { active, at } = session.session.wake();
      expect({ live: (await supervisorTasks(session.session)).length, active, at }).toEqual({
        live: 0,
        active: false,
        at: undefined,
      });

      // The next opportunity repairs it: the session arms a new heartbeat, asleep to its next look.
      expect(await session.agent.supervisor.ensure(session.session, context)).toEqual({
        armed: true,
      });
      const repaired = await supervisorTask(session.session);
      expect(repaired.record.id).not.toBe(first.record.id);
      expect(session.session.wake().at).toBe(NOW + SUPERVISOR_INTERVAL_MS);
    } finally {
      await session.close();
    }
  });

  it("says once, in one sentence, when it cannot arm its next look", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      // A session that cannot arm its heartbeat says so once, rather than looking healthy or repeating itself.
      expect(
        await session.agent.supervisor.stoppedWatching(
          session.session,
          "the storage refused the task",
          context,
        ),
      ).toBe(true);
      expect(
        await session.agent.supervisor.stoppedWatching(
          session.session,
          "the storage refused the task",
          context,
        ),
      ).toBe(false);
      expect(await heard(session)).toEqual([stoppedWatchingReport("the storage refused the task")]);
      // It is one sentence, and it names what stopped.
      expect(stoppedWatchingReport("the storage refused the task")).toBe(
        "I have stopped watching: nothing is armed to look at this session's work, and arming it failed (the storage refused the task).",
      );
    } finally {
      await session.close();
    }
  });

  it("reports a chain that cannot continue, naming the instruction and why, once", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      // A recurring instruction whose delivery faulted before it armed its next occurrence: its timezone cannot be
      // read, so the chain stopped and nothing of it is scheduled any more.
      const instruction: ScheduledInstruction = {
        id: "schedule:nightly",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Sweep the open pull requests",
        runAt: NOW - MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Not/AZone" },
      };
      const created = await session.session.commit(
        (tx) =>
          tx.createTask(DeliverScheduledInstruction, instruction, {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          }),
        context,
      );
      session.session.resume();
      // The fault ends the delivery after its retries: the terminal receipt is the look's input.
      const ended = await session.session.waitForTask(created, context);
      expect(ended.state).toMatchObject({ status: "terminal", outcome: { status: "faulted" } });

      const first = await session.supervise(NOW + MINUTE);
      expect(first.woke).toEqual(["supervisor:chain:schedule:nightly"]);
      const [sentence] = await heard(session);
      expect(sentence).toContain("[scheduled instruction schedule:nightly]");
      expect(sentence).toContain("Sweep the open pull requests");
      expect(sentence).toContain("stopped");
      // Which instruction stopped, and why: its delivery failed, with the reason the fault recorded.
      expect(sentence).toContain("Invalid time zone");
      expect(sentence).toBe(
        stoppedChainReport(instruction, {
          instruction,
          outcome: "failed",
          reason: (ended.state as { outcome: { error: { message: string } } }).outcome.error
            .message,
        }),
      );
      // Once: a later look reads the same ended delivery and says nothing more.
      expect((await session.supervise(NOW + 2 * MINUTE)).woke).toEqual([]);
      expect((await heard(session)).length).toBe(1);
    } finally {
      await session.close();
    }
  });

  it("says nothing of a chain that carried on past a failed delivery", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      // A recurring delivery that faulted after its next occurrence was armed: the chain carried on, so nobody hears.
      const failed: ScheduledInstruction = {
        id: "schedule:nightly",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Sweep the open pull requests",
        runAt: NOW - MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Not/AZone" },
      };
      const successor: ScheduledInstruction = {
        id: "schedule:next",
        conversationId: ROOT_CONVERSATION_ID,
        instruction: "Summarize the open pull requests",
        runAt: NOW + 24 * 60 * MINUTE,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
        from: "schedule:nightly",
      };
      const failedTask = await session.session.commit(async (tx) => {
        await tx.createTask(DeliverScheduledInstruction, successor, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        });
        return tx.createTask(DeliverScheduledInstruction, failed, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        });
      }, context);
      session.session.resume();
      await session.session.waitForTask(failedTask, context);

      const look = await session.supervise(NOW + MINUTE);
      expect(look.woke).toEqual([]);
      expect(await heard(session)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("produces no report at all while it is idle", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      // A session with nothing to watch: the look reads nothing from GitHub, spends no model turn, and says nothing.
      const idle = await session.supervise(NOW);
      expect(idle).toMatchObject({ watched: 0, acted: [], woke: [] });
      expect(await heard(session)).toEqual([]);
      expect(github.reads).toBe(0);
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });
});
