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
import { sameCommit } from "../src/github/gh.ts";
import { DeliverScheduledInstruction, type ScheduledInstruction } from "../src/schedule.ts";
import {
  SUPERVISOR_INTERVAL_MS,
  Supervision,
  cancelledChainReport,
  createSupervisorExtension,
  staleRecord,
  stoppedChainReport,
  stoppedWatchingReport,
} from "../src/supervisor.ts";
import type { WorkItem, WorkItemsState } from "../src/workitems.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { MAX_AUTO_ROUNDS, WorkItems } from "../src/workitems.ts";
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
        github,
        deployedVersion: () => tag,
        harness: () => session,
      });
      return restarted.supervise(session, now, context);
    },
    /** What production's build carries from now on, as the next deploy replaces it. */
    deploy(next: string) {
      tag = next;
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
  it("hands a pull request that conflicts with its base back to its worker, once", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ mergeable: false }));
    const session = await open(github);
    try {
      await session.put(seeded({ items: {} }, { status: "done" }));
      const first = await session.supervise();
      expect(first.acted).toEqual(["scheduled the branch update of #7"]);
      expect((await session.read()).items["7"]).toMatchObject({
        status: "queued",
        pending: [{ id: "supervisor-conflict-head000" }],
      });

      // The same head conflicts still, and the branch update it already scheduled is the whole answer.
      const again = await session.superviseAgain(NOW + MINUTE);
      expect(again.acted).toEqual([]);
      expect((await session.read()).items["7"]!.pending).toHaveLength(1);
      expect(session.turns()).toBe(0);

      // Work items open their pull requests as drafts, and a draft conflicts with its base just as a ready one does.
      await session.put(seeded({ items: {} }));
      github.pulls.set(1, pull({ state: "draft", head: "draft0001", mergeable: false }));
      const draft = await session.supervise(NOW + 2 * MINUTE);
      expect(draft.acted).toEqual(["scheduled the branch update of #7"]);
      expect((await session.read()).items["7"]!.pending).toMatchObject([
        { id: "supervisor-conflict-draft00" },
      ]);
    } finally {
      await session.close();
    }
  });

  it("says once, to a person, when a conflicted branch has no worker that may update it", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ mergeable: false }));
    const session = await open(github);
    try {
      // A person's hold keeps the worker from updating anything: the conflict is theirs to move.
      await session.put(
        seeded(
          { items: {} },
          {
            holds: [{ by: "alice", until: "the design is settled", to: { kind: "chat" } }],
          },
        ),
      );
      const first = await session.supervise();
      expect(first.woke).toEqual(["supervisor:conflict:7:head0000001"]);
      expect((await session.read()).items["7"]!.pending).toEqual([]);
      const report = await session.sent(ROOT_CONVERSATION_ID, "supervisor:conflict:7:head0000001");
      expect(report?.status).not.toBe("unanswered");

      // One wake per condition: the next look leaves the person's hold as quiet as they asked for.
      expect((await session.supervise(NOW + MINUTE)).woke).toEqual([]);
      expect((await session.superviseAgain(NOW + 40 * MINUTE)).woke).toEqual([]);
      expect(session.turns()).toBe(1);
    } finally {
      await session.close();
    }
  });

  it("hands a red check back to its worker once per head, and not again after a restart", async () => {
    const github = new FakeGitHub();
    github.pulls.set(
      1,
      pull({ checks: [{ name: "test", result: "failure", detail: "two tests failed" }] }),
    );
    const session = await open(github);
    try {
      await session.put(seeded({ items: {} }));
      // The first look only sees the red check; a check gets the grace period a verification gives it.
      expect((await session.supervise()).woke).toEqual([]);
      const scheduled = await session.supervise(NOW + 11 * MINUTE);
      expect(scheduled.acted).toEqual(["scheduled repair of #7's failing checks"]);
      expect((await session.read()).items["7"]).toMatchObject({
        status: "queued",
        autoRounds: 1,
        pending: [{ auto: true, request: expect.stringContaining("two tests failed") }],
      });
      expect(session.turns()).toBe(0);

      // A restarted supervisor reads the record the first one left: the same condition wakes nobody again.
      const again = await session.superviseAgain(NOW + 20 * MINUTE);
      expect(again.woke).toEqual([]);
      const later = await session.supervise(NOW + 40 * MINUTE);
      expect(later.woke).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("hands exhausted red checks to a person and clears readiness", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ checks: [{ name: "test", result: "failure" }] }));
    const session = await open(github);
    try {
      await session.put(seeded({ items: {} }, { status: "done", autoRounds: MAX_AUTO_ROUNDS }));
      await session.supervise();
      const result = await session.supervise(NOW + 11 * MINUTE);
      expect(result.woke).toEqual(["supervisor:checks-exhausted:7:head0000001"]);
      const current = (await session.read()).items["7"]!;
      expect(current).toMatchObject({
        status: "needs-human",
        pending: [],
        autoRounds: MAX_AUTO_ROUNDS,
      });
      expect(current.prReady).toBeUndefined();
      expect((await session.superviseAgain(NOW + 30 * MINUTE)).woke).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("retries an exhaustion report after the item state was saved and the supervisor stopped", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ checks: [{ name: "test", result: "failure" }] }));
    const session = await open(github);
    try {
      await session.put(
        seeded(
          { items: {} },
          {
            status: "needs-human",
            prReady: false,
            wait: `Checks still fail after ${MAX_AUTO_ROUNDS} automatic repair rounds.`,
            autoRounds: MAX_AUTO_ROUNDS,
          },
        ),
      );
      await session.supervise();
      expect((await session.superviseAgain(NOW + 11 * MINUTE)).woke).toEqual([
        "supervisor:checks-exhausted:7:head0000001",
      ]);
      expect((await session.superviseAgain(NOW + 30 * MINUTE)).woke).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("leaves a failed draft waiting for a person after its repair rounds are exhausted", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "draft", checks: [{ name: "test", result: "failure" }] }));
    const session = await open(github);
    try {
      await session.put(
        seeded({ items: {} }, { status: "needs-human", autoRounds: MAX_AUTO_ROUNDS }),
      );
      await session.supervise();
      const result = await session.supervise(NOW + 11 * MINUTE);
      expect(result.woke).toEqual([]);
      expect(result.acted).toEqual([]);
      expect((await session.read()).items["7"]).toMatchObject({
        status: "needs-human",
        pending: [],
      });
      expect(session.turns()).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("gives a ready, proven pull request under merge: auto the delivery its item takes, once per head", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull());
    // The file lets the agent merge, and only records work, so the delivery turn is what this test reads.
    github.config =
      'repo: acme/widgets\nmention: "@widget-bot"\nallow: [alice]\nmerge: auto\nrecord: true\n';
    const session = await open(github);
    try {
      // A container's worker is the only kind that may merge, so only its item is given a delivery turn.
      await session.put(seeded({ items: {} }, { sandbox: "linux" }));
      const first = await session.supervise();
      expect(first.acted).toEqual(["gave #7 its delivery turn"]);
      // The delivery is the item's own step, and its request names the head it is for (`head` when the item has not
      // recorded one yet), so a later head gets a delivery of its own.
      expect((await session.read()).items["7"]!.pending).toMatchObject([
        { id: "delivery-ready-head", delivery: true },
      ]);
      // The size of the change and what it touches are not read anywhere: what this code reads is the pull request
      // and the checks of its head, never the diff.
      expect(github.diffs).toBe(0);

      // One turn per head: the next look, and a restarted one, schedule nothing again.
      expect((await session.supervise(NOW + MINUTE)).acted).toEqual([]);
      expect((await session.superviseAgain(NOW + 2 * MINUTE)).acted).toEqual([]);
      expect((await session.read()).items["7"]!.pending).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it("closes an item whose pull request merged while it rested, and releases its sandbox", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged", mergedSha: "merged0001", mergedBy: "widget-bot" }));
    const session = await open(github);
    try {
      await session.put(
        seeded(
          { items: {} },
          {
            status: "done",
            mergeAccount: "widget-bot",
            sandboxId: "sandbox-3",
          },
        ),
      );
      const first = await session.supervise();
      expect(first.acted).toEqual(["closed #7, whose pull request merged"]);
      expect((await session.read()).items["7"]).toMatchObject({
        status: "closed",
        merged: true,
        mergedSha: "merged0001",
      });
      // Its sandbox is released, as the repository's own close path does; an item merely marked merged would keep it.
      expect(session.sandboxes.destroyed).toContain("sandbox-3");

      // The webhook that arrives after this look finds the merge already handled: one close, not two.
      const again = await session.superviseAgain(NOW + MINUTE);
      expect(again.acted).toEqual([]);
      expect((await session.read()).items["7"]!.status).toBe("closed");
    } finally {
      await session.close();
    }
  });

  it("speaks once when a merge never became the deployed build, and stops watching once it does", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    const session = await open(github, "deployed0001");
    try {
      // Production serves a commit the merge contains: it is older than the merge, which is what a deploy that never
      // landed or was rolled back leaves behind.
      github.branch(["deployed0001", "merged0001"]);
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      // The merge is seen now: the grace period starts here, and nothing is said yet.
      const first = await session.supervise();
      expect(first.woke).toEqual([]);
      expect(first.watched).toBe(1);

      const late = await session.supervise(NOW + 16 * MINUTE);
      expect(late.woke).toEqual(["supervisor:deploy:merged0001:deployed0001"]);
      const report = await session.sent(ROOT_CONVERSATION_ID, late.woke[0]!);
      expect(report?.status).not.toBe("unanswered");
      // The sentence names the item, both commits, and which of the two is older.
      const sentence = (await heard(session)).find((line) =>
        line.includes("the deployed build is"),
      )!;
      expect(sentence).toContain('[work item #7 "A change"]');
      expect(sentence).toContain("merged as merged0");
      expect(sentence).toContain("the deployed build is deploye");
      expect(sentence).toContain("older than the merge and does not contain it");
      expect(sentence).toContain("https://github.com/acme/widgets/pull/1");

      // The same build and version are one condition: a look that repeats, or a restart, says nothing again.
      expect((await session.supervise(NOW + 20 * MINUTE)).woke).toEqual([]);
      expect((await session.superviseAgain(NOW + 30 * MINUTE)).woke).toEqual([]);
      // Nothing is retracted either: there was nothing false to take back.
      expect((await heard(session)).filter((line) => line.includes("no longer stands"))).toEqual(
        [],
      );
    } finally {
      await session.close();
    }
  });

  it("reads a build on top of the merge as the deploy that landed, and says nothing", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    const session = await open(github, "nextmerge01");
    try {
      // The merge is in production, and the merge that landed after it is the build serving now: the merge's own
      // commit stopped being what production serves without anything rolling back.
      github.branch(["merged0001", "nextmerge01"]);
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      const first = await session.supervise();
      expect(first.woke).toEqual([]);
      expect(first.acted).toEqual([]);
      // Its deploy is settled, so the merge is recorded as served and the watch ends.
      expect(first.watched).toBe(0);
      expect((await session.supervision())?.deployed).toEqual(["merged0001"]);
      expect((await session.read()).items["7"]!.mergedSha).toBe("merged0001");

      // A later look, and a restarted one, find nothing to say either.
      expect((await session.supervise(NOW + 16 * MINUTE)).woke).toEqual([]);
      expect((await session.superviseAgain(NOW + 30 * MINUTE)).woke).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("says nothing when production's build and the merge are on lines that contain neither", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    const session = await open(github, "other00001");
    try {
      // Production's build and the merge are on lines that contain neither: no evidence of a rollback, so nothing is
      // said and nothing is recorded as served.
      github.branch(["other00001"], ["merged0001"]);
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      expect((await session.supervise()).woke).toEqual([]);
      const late = await session.supervise(NOW + 16 * MINUTE);
      expect(late.woke).toEqual([]);
      expect((await session.supervision())?.deployed).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it("says nothing when the deployed build's commit cannot be read", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    // A build whose version tag names no commit of this repository: GitHub refuses the comparison.
    const session = await open(github, "unreadable1");
    try {
      github.branch(["merged0001"]);
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      expect((await session.supervise()).woke).toEqual([]);
      expect((await session.supervise(NOW + 16 * MINUTE)).woke).toEqual([]);
      expect((await session.supervision())?.deployed).toBeUndefined();

      // An unversioned build is no evidence either: the tag reads as nothing at all.
      session.deploy("");
      expect((await session.supervise(NOW + 20 * MINUTE)).woke).toEqual([]);
      expect((await session.supervision())?.deployed).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it("retracts a report that a merge did not deploy once a build containing it serves", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    const session = await open(github, "nextmerge01");
    try {
      github.branch(["before0001", "merged0001", "nextmerge01"]);
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      // What an earlier look left behind: it reported this merge as undeployed.
      await session.session.commit(async (tx) => {
        const doc = await tx.doc(Supervision);
        doc.conditions["deploy:merged0001"] = {
          signature: "merged0001:before0001",
          at: NOW - 30 * MINUTE,
          did: "woke",
        };
      }, context);

      session.deploy("unreadable");
      expect((await session.supervise()).woke).toEqual([]);
      expect((await session.supervision())?.conditions["deploy:merged0001"]?.did).toBe("woke");
      session.deploy("");
      expect((await session.supervise()).woke).toEqual([]);
      expect((await session.supervision())?.conditions["deploy:merged0001"]?.did).toBe("woke");

      session.deploy("nextmerge01");
      const look = await session.supervise();
      expect(look.woke).toEqual(["supervisor:deploy-corrected:merged0001"]);
      const sentence = (await heard(session)).find((line) => line.includes("no longer stands"))!;
      expect(sentence).toContain('[work item #7 "A change"]');
      expect(sentence).toContain("deployed build nextmer");
      expect(sentence).toContain("contains its merge merged0");
      expect(sentence).toContain("https://github.com/acme/widgets/pull/1");
      // The retraction is one line, once: the merge is recorded as served, and a later look says nothing.
      const record = await session.supervision();
      expect(record?.deployed).toEqual(["merged0001"]);
      // The record of the alarm goes with the condition it was about: nothing keeps a report that no longer stands.
      expect(record?.conditions["deploy:merged0001"]).toBeUndefined();
      expect((await session.supervise(NOW + 16 * MINUTE)).woke).toEqual([]);
      expect(
        (await heard(session)).filter((line) => line.includes("no longer stands")),
      ).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it("stops watching a merged item once production serves its commit", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ state: "merged" }));
    const session = await open(github, "merged0001");
    try {
      await session.put(
        seeded({ items: {} }, { status: "closed", merged: true, mergedSha: "merged0001" }),
      );
      const first = await session.supervise();
      expect(first.woke).toEqual([]);
      // Nothing is alive to watch: the supervisor that finds that out ends, and the session starts another when the
      // work does.
      expect(first.watched).toBe(0);
      expect((await session.supervision())?.deployed).toEqual(["merged0001"]);
    } finally {
      await session.close();
    }
  });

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

  it("cancels a scheduled instruction that asks a turn to look at the session's own work", async () => {
    const github = new FakeGitHub();
    const session = await open(github);
    try {
      await session.session.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:supervise",
              conversationId: ROOT_CONVERSATION_ID,
              instruction:
                "Read work_items and each open pull request, and decide what needs attention.",
              runAt: NOW + 60 * MINUTE,
              recurrence: { cadence: { unit: "hour", interval: 1 }, timezone: "UTC" },
            },
            {
              ownership: { kind: "conversation" },
              conversationId: ROOT_CONVERSATION_ID,
              background: true,
            },
          ),
        context,
      );
      const first = await session.supervise();
      expect(first.acted).toEqual(["cancelled the supervisory instruction schedule:supervise"]);
      // A chain that cannot continue because the session cancelled it says which instruction stopped and why, once.
      expect(first.woke).toEqual(["supervisor:instruction:schedule:supervise"]);
      expect(await heard(session)).toEqual([
        cancelledChainReport(
          {
            id: "schedule:supervise",
            conversationId: ROOT_CONVERSATION_ID,
            instruction:
              "Read work_items and each open pull request, and decide what needs attention.",
            runAt: NOW + 60 * MINUTE,
            recurrence: { cadence: { unit: "hour", interval: 1 }, timezone: "UTC" },
          },
          "it asks a turn to read this session's work, which the session does itself in code",
        ),
      ]);
      // Once: a later look finds the instruction already cancelled and says nothing more.
      const again = await session.superviseAgain(NOW + MINUTE);
      expect(again.acted).toEqual([]);
      expect(again.woke).toEqual([]);
      expect((await heard(session)).length).toBe(1);
    } finally {
      await session.close();
    }
  });

  it("says and stores nothing while the session's work is healthy", async () => {
    const github = new FakeGitHub();
    // Green, ready, and under a rule a person merges: nothing here is the supervisor's to do.
    github.pulls.set(1, pull());
    const session = await open(github);
    try {
      // No rule lets the harness merge it, which is the default: a person merges.
      await session.put(seeded({ items: {} }));
      const first = await session.supervise();
      expect(first).toMatchObject({ acted: [], woke: [], watched: 1 });
      expect(await session.supervision()).toBeUndefined();
      expect(session.turns()).toBe(0);
      expect((await session.read()).items["7"]!.pending).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("costs no GitHub reads and no model turns while nothing is watched, and three requests a look while it is", async () => {
    const github = new FakeGitHub();
    github.pulls.set(1, pull({ mergeable: false }));
    const session = await open(github);
    try {
      // An idle session: nothing is watched, so a look reads nothing, wakes nobody and says nothing.
      const idle = await session.supervise();
      expect(idle).toMatchObject({ watched: 0, acted: [], woke: [] });
      expect(github.reads).toBe(0);
      expect(session.turns()).toBe(0);
      // What an idle session costs a day: its next look every five minutes — 288 wakes — each one a short read of its
      // own durable state, about 18 storage reads and no write, with no GitHub request and no model turn. The heartbeat
      // is armed whether or not it watches work.
      expect(SUPERVISOR_INTERVAL_MS).toBe(5 * MINUTE);
      expect((24 * 60 * MINUTE) / SUPERVISOR_INTERVAL_MS).toBe(288);

      // An hour of a session with one watched pull request: twelve looks, which end once their work is settled.
      await session.put(seeded({ items: {} }));
      let busyReads = 0;
      let busyTurns = 0;
      for (let look = 0; look < 12; look++) {
        const before = { reads: github.reads, turns: session.turns() };
        await session.supervise(NOW + look * 5 * MINUTE);
        busyReads += github.reads - before.reads;
        busyTurns += session.turns() - before.turns;
      }
      // Three requests a look — the pull request, the checks of its head, and the rules that decide what it may do —
      // and no model turn at all.
      expect(busyReads).toBe(36);
      expect(busyTurns).toBe(0);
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

  it("compares commit names as one commit, abbreviated or not", () => {
    expect(sameCommit("abc1234def", "abc1234")).toBe(true);
    expect(sameCommit("abc1234", "def5678")).toBe(false);
    expect(sameCommit("", "abc1234")).toBe(false);
  });
});
