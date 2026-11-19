import { describe, expect, it } from "vitest";
import type {
  BranchCommit,
  CheckRunSummary,
  WorkflowJob,
  WorkflowRun,
} from "../src/github/client.ts";
import {
  BASE_CHECKS_TOOL_NAME,
  CI_RUNS_TOOL_NAME,
  createBaseChecksTool,
  createCiRunsTool,
  createDeployStateTool,
  createRepositoryStateTools,
  DEPLOY_STATE_TOOL_NAME,
  deployStanding,
  failingTestOf,
  type StateReads,
} from "../src/github/state.ts";

/** One run as GitHub reports it: a green CI run unless a test says otherwise. */
const run = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 1,
  workflow: "CI",
  status: "completed",
  conclusion: "success",
  url: "https://github.com/acme/widgets/actions/runs/1",
  event: "push",
  sha: "head0001",
  ...overrides,
});

/** One check as GitHub reports it: a green job of run 1. */
const check = (overrides: Partial<CheckRunSummary> = {}): CheckRunSummary => ({
  name: "test",
  status: "completed",
  conclusion: "success",
  url: "https://github.com/acme/widgets/actions/runs/1/job/11",
  runId: 1,
  jobId: 11,
  ...overrides,
});

/** One job of a run, with one failing step unless a test says otherwise. */
const job = (overrides: Partial<WorkflowJob> = {}): WorkflowJob => ({
  id: 11,
  name: "test",
  status: "completed",
  conclusion: "failure",
  steps: [
    { name: "pnpm install", status: "completed", conclusion: "success" },
    { name: "pnpm test", status: "completed", conclusion: "failure" },
  ],
  ...overrides,
});

/**
 * GitHub as these tools read it, without a network: the runs and checks of a ref, one job's log, and a comparison of
 * commits by ancestry. A commit it was never told about is one GitHub refuses, as an unknown ref is to the real
 * client.
 */
class FakeState implements StateReads {
  readonly lines = new Map<string, string[]>();
  runs: WorkflowRun[] = [];
  readonly jobs = new Map<number, WorkflowJob[]>();
  readonly logs = new Map<number, string | null>();
  checks: CheckRunSummary[] = [];
  /** The base branch's head; `null` when this repository has no such branch. */
  head: string | null = "base0001";
  /** What GitHub answers a read with, as a 403 or a rate limit does; nothing is read then. */
  refused: Error | undefined;
  /** Every ref these tools read, in order, so a test sees which one was defaulted. */
  readonly refs: string[] = [];

  /** Places commits, one line per argument, oldest first: `branch(["a", "b"])` makes `a` an ancestor of `b`. */
  branch(...lines: ReadonlyArray<readonly string[]>): void {
    this.lines.clear();
    for (const line of lines)
      line.forEach((sha, index) => this.lines.set(sha, line.slice(0, index + 1)));
  }

  branchHead = async (branch: string): Promise<string | null> => {
    this.refs.push(branch);
    return this.head;
  };

  /**
   * GitHub's comparison: the commits `head` has that `base` lacks. Empty in the direction of a build means that
   * build contains the commit; a refusal is a commit GitHub does not hold.
   */
  compareCommits = async (base: string, head: string): Promise<BranchCommit[]> => {
    const held = this.lines.get(head);
    const lacks = this.lines.get(base);
    if (held === undefined || lacks === undefined)
      throw new Error(`GitHub has no commit ${base} or ${head} of acme/widgets`);
    return held
      .filter((sha) => !lacks.includes(sha))
      .map((sha) => ({ sha, tree: sha, message: sha, author: "", committer: "" }));
  };

  workflowRuns = async (ref: string): Promise<WorkflowRun[]> => {
    this.refs.push(ref);
    if (this.refused !== undefined) throw this.refused;
    return this.runs;
  };

  runJobs = async (runId: number): Promise<WorkflowJob[]> => this.jobs.get(runId) ?? [];

  jobLog = async (jobId: number): Promise<string | null> => this.logs.get(jobId) ?? null;

  checkRuns = async (ref: string): Promise<CheckRunSummary[]> => {
    this.refs.push(ref);
    if (this.refused !== undefined) throw this.refused;
    return this.checks;
  };
}

/** What these tools are told besides GitHub: the base branch, and the commit production reports. */
const reads = (
  github: StateReads | undefined,
  overrides: { readonly branch?: string; readonly deployed?: string } = {},
) => ({
  github,
  baseBranch: async () => overrides.branch ?? "main",
  deployedVersion: () => overrides.deployed ?? "",
});

/** The text one tool answer carries. */
const textOf = (output: readonly { readonly type: string; readonly text: string }[]): string =>
  output
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

describe("ci_runs", () => {
  it("reads a green run set as passed, over the base branch by default", async () => {
    const github = new FakeState();
    github.runs = [
      run(),
      run({ id: 2, workflow: "deploy", url: "https://github.com/acme/widgets/actions/runs/2" }),
    ];
    const result = await createCiRunsTool(reads(github)).execute({});

    expect(textOf(result.output)).toBe(
      [
        "Workflow runs for main:",
        "- CI: completed, success · https://github.com/acme/widgets/actions/runs/1",
        "- deploy: completed, success · https://github.com/acme/widgets/actions/runs/2",
      ].join("\n"),
    );
    // The base branch is what it read, and it opened no job: a passing run says everything it has to say.
    expect(github.refs).toEqual(["main"]);
    expect(result.details.runs).toHaveLength(2);
  });

  it("names the failing job, its step and the end of its log, with the test the log names", async () => {
    const github = new FakeState();
    github.runs = [run({ id: 7, conclusion: "failure" })];
    github.jobs.set(7, [job()]);
    github.logs.set(
      11,
      [
        "2026-11-19T10:00:00.000Z pnpm install",
        "2026-11-19T10:01:00.000Z AssertionError: expected 1 to be 2",
        "2026-11-19T10:01:00.000Z FAIL test/supervisor.test.ts > the deploy alarm > reports once",
        "2026-11-19T10:01:00.000Z  at test/supervisor.test.ts:12:3",
      ].join("\n"),
    );

    const text = textOf((await createCiRunsTool(reads(github)).execute({})).output);

    expect(text).toContain(
      "- CI: completed, failure · https://github.com/acme/widgets/actions/runs/1",
    );
    expect(text).toContain('  failed job "test", step "pnpm test"');
    // The failing test is named from a log line every one of which carries a timestamp prefix.
    expect(text).toContain(": test/supervisor.test.ts > the deploy alarm > reports once");
    expect(text).toContain("  log (end):");
    expect(text).toContain("AssertionError: expected 1 to be 2");
  });

  it("reads a queued run as queued, which is not a failure and opens no job", async () => {
    const github = new FakeState();
    github.runs = [run({ id: 9, status: "queued", conclusion: null })];
    // A queued run is not failed, so nothing opens its jobs: reading one would be reading a failure that is not there.
    github.runJobs = async (runId: number) => {
      throw new Error(`a queued run's jobs were read (run ${runId})`);
    };

    const result = await createCiRunsTool(reads(github)).execute({});
    const text = textOf(result.output);

    expect(text).toBe(
      "Workflow runs for main:\n- CI: queued, no conclusion yet (not a failure) · https://github.com/acme/widgets/actions/runs/1",
    );
    expect(text).not.toContain("failed job");
    expect(result.details.failures).toEqual([]);
  });

  it("honours the ref it is given", async () => {
    const github = new FakeState();
    github.runs = [run()];
    await createCiRunsTool(reads(github)).execute({ ref: "superagent/chat-55" });
    expect(github.refs).toEqual(["superagent/chat-55"]);
  });

  it("refuses a read GitHub would not answer, instead of reading it as no CI", async () => {
    const github = new FakeState();
    github.refused = new Error("read the runs of main failed: 403 API rate limit exceeded");
    await expect(createCiRunsTool(reads(github)).execute({})).rejects.toThrow(
      /could not read the workflow runs of main: read the runs of main failed: 403 API rate limit exceeded/,
    );
  });

  it("names a repository with no workflow as exactly that", async () => {
    const github = new FakeState();
    const text = textOf((await createCiRunsTool(reads(github)).execute({})).output);
    expect(text).toBe(
      "GitHub reports no workflow run for main: the repository has no workflow, or none ran for the commit it names. That is the state GitHub reported, not a refusal.",
    );
  });
});

describe("base_checks", () => {
  it("reads green checks on the base branch by default", async () => {
    const github = new FakeState();
    github.checks = [check(), check({ name: "check", url: "…/job/12", jobId: 12 })];
    const result = await createBaseChecksTool(reads(github)).execute({});

    expect(textOf(result.output)).toBe(
      "main is green: 2 checks, every one completed as success, neutral or skipped.",
    );
    expect(result.details.green).toBe(true);
    expect(github.refs).toEqual(["main"]);
  });

  it("reads a check that has not finished as not finished, not as failed", async () => {
    const github = new FakeState();
    github.checks = [check(), check({ name: "check", status: "in_progress", conclusion: null })];
    const text = textOf((await createBaseChecksTool(reads(github)).execute({})).output);
    expect(text).toBe(
      "The checks on main have not finished: 1 of 2 still queued or running, and none has failed.",
    );
  });

  it("names the failing test a failing check's log holds", async () => {
    const github = new FakeState();
    github.checks = [
      check({ name: "check" }),
      check({ name: "test", conclusion: "failure", url: "…/job/11" }),
    ];
    github.logs.set(
      11,
      "RUN v3.2.4 /repo\nFAIL test/github-state.test.ts > base_checks > names the failing test",
    );

    const result = await createBaseChecksTool(reads(github)).execute({});
    const text = textOf(result.output);

    expect(text).toContain("main is not green: 1 of 2 checks failed.");
    expect(text).toContain("- test: completed, failure · …/job/11");
    expect(text).toContain(
      '  failed job "test": test/github-state.test.ts > base_checks > names the failing test',
    );
    expect(text).toContain("RUN v3.2.4 /repo");
    expect(result.details.green).toBe(false);
    expect(result.details.failures).toHaveLength(1);
  });

  it("uses a check's own summary when no job stands behind it", async () => {
    const github = new FakeState();
    github.checks = [
      check({
        name: "Devin Review",
        conclusion: "failure",
        jobId: undefined,
        runId: undefined,
        detail: "3 findings",
      }),
    ];
    const text = textOf((await createBaseChecksTool(reads(github)).execute({})).output);
    expect(text).toContain('  failed job "Devin Review"');
    // A check another app reports has no job log: its own summary is what says why it failed.
    expect(text).toContain("  its own summary:");
    expect(text).toContain("3 findings");
  });

  it("names a ref with no check run as one, and refuses a read GitHub would not answer", async () => {
    const github = new FakeState();
    expect(textOf((await createBaseChecksTool(reads(github)).execute({})).output)).toBe(
      "GitHub reports no check run for main: the repository has no workflow that checks it, or none ran for the commit it names. That is not the same as green, and it is not a refusal.",
    );
    github.refused = new Error("read the checks of main failed: 403 API rate limit exceeded");
    await expect(createBaseChecksTool(reads(github)).execute({})).rejects.toThrow(
      /could not read the checks of main: .*403/,
    );
  });
});

describe("deploy_state", () => {
  it("reads a base branch's newer commit as a deploy that did not land, and names which is newer", async () => {
    const github = new FakeState();
    github.branch(["older01", "middle1", "base0001"]);
    github.runs = [run({ id: 5, workflow: "deploy", conclusion: "success" })];

    const result = await createDeployStateTool(reads(github, { deployed: "older01" })).execute({});
    const text = textOf(result.output);

    expect(text).toContain(
      "The deployed build older01 is older than the base branch main's head (base000), which is newer by 2 commits: the build does not contain it, so a deploy of it did not land.",
    );
    // The runs covering the deployed commit are read, so a deploy run's own result is readable.
    expect(github.refs).toContain("older01");
    expect(text).toContain(
      "Workflow runs covering the deployed commit older01: deploy completed, success · https://github.com/acme/widgets/actions/runs/1.",
    );
    expect(result.details).toMatchObject({ standing: "older", commits: 2 });
  });

  it("reads a build that contains the base branch's head as the deploy that landed", async () => {
    const github = new FakeState();
    github.branch(["base0001", "merged01", "tag00001"]);
    const text = textOf(
      (await createDeployStateTool(reads(github, { deployed: "tag00001" })).execute({})).output,
    );
    expect(text).toContain(
      "The deployed build tag0000 contains the base branch main's head (base000): the deploy landed, and the build is that commit or a newer one.",
    );
  });

  it("places the deployed build against a commit the caller names", async () => {
    const github = new FakeState();
    github.branch(["older01", "merged01"]);
    const text = textOf(
      (
        await createDeployStateTool(reads(github, { deployed: "older01" })).execute({
          commit: "merged01",
        })
      ).output,
    );
    expect(text).toContain(
      "The deployed build older01 is older than the commit you named (merged0), which is newer by 1 commit",
    );
    // No branch was read: the caller named what it compares with.
    expect(github.refs).not.toContain("main");
  });

  it("claims nothing when the tag or the base branch cannot be placed", async () => {
    const github = new FakeState();
    github.branch(["base0001"]);
    github.runs = [];
    const text = textOf(
      (await createDeployStateTool(reads(github, { deployed: "deadbee" })).execute({})).output,
    );

    expect(text).toContain(
      "GitHub cannot place the deployed build deadbee against the base branch main's head (base000)",
    );
    expect(text).toContain("so nothing is claimed about whether a deploy landed");
    expect(text).not.toContain("did not land");
    // No workflow covers it: said as that, not as a healthy deploy.
    expect(text).toContain("No workflow run covers the deployed commit deadbee");
  });

  it("reports a runs read it was refused, never as no deploy workflow", async () => {
    const github = new FakeState();
    github.branch(["base0001", "tag00001"]);
    github.refused = new Error("read the runs of tag00001 failed: 403 API rate limit exceeded");
    const text = textOf(
      (await createDeployStateTool(reads(github, { deployed: "tag00001" })).execute({})).output,
    );
    expect(text).toContain(
      "The workflow runs covering the deployed commit tag0000 could not be read: read the runs of tag00001 failed: 403",
    );
    expect(text).not.toContain("No workflow run covers");
  });

  it("says a build with no version tag cannot be placed at all", async () => {
    const github = new FakeState();
    const text = textOf((await createDeployStateTool(reads(github)).execute({})).output);
    expect(text).toBe(
      "The deployed Worker reports no commit, because its build carries no version tag, so nothing can be placed against the base branch.",
    );
  });
});

describe("deployStanding", () => {
  it("counts the commits between an older build and a newer commit", async () => {
    const github = new FakeState();
    github.branch(["older01", "middle1", "base0001"]);
    expect(await deployStanding(github, "older01", "base0001")).toEqual({
      standing: "older",
      commits: 2,
    });
    expect(await deployStanding(github, "base0001", "older01")).toEqual({
      standing: "landed",
      commits: 0,
    });
    // An abbreviation of the other is the same commit, without a call.
    expect(await deployStanding(github, "base0001abc", "base0001")).toEqual({
      standing: "landed",
      commits: 0,
    });
    // Two lines that contain neither, and a commit GitHub does not hold: no evidence either way.
    expect(await deployStanding(github, "base0001", "other001")).toEqual({
      standing: "unknown",
      commits: 0,
    });
    expect(await deployStanding(github, "base0001", "gone0001")).toEqual({
      standing: "unknown",
      commits: 0,
    });
    expect(await deployStanding(github, "", "base0001")).toEqual({
      standing: "unknown",
      commits: 0,
    });
  });
});

describe("failingTestOf", () => {
  it("finds the failing test a log names, and nothing when it names none", () => {
    expect(failingTestOf("ok\nFAIL test/one.test.ts > suite > case\nboom")).toBe(
      "test/one.test.ts > suite > case",
    );
    // A downloaded log prefixes every line with a timestamp, which is not part of the test's name.
    expect(failingTestOf("2026-11-19T10:01:00.1234567Z FAIL test/two.test.ts > case")).toBe(
      "test/two.test.ts > case",
    );
    expect(failingTestOf("  × names the thing")).toBe("names the thing");
    expect(failingTestOf("all good")).toBeUndefined();
  });
});

describe("without GitHub configured", () => {
  it("refuses plainly, rather than reporting no CI, checks or deploy", async () => {
    const deps = reads(undefined);
    const refusal =
      /GitHub is not configured for this session, so no CI run, check or deploy state can be read/;
    await expect(createCiRunsTool(deps).execute({})).rejects.toThrow(refusal);
    await expect(createDeployStateTool(deps).execute({})).rejects.toThrow(refusal);
    await expect(createBaseChecksTool(deps).execute({})).rejects.toThrow(refusal);
    expect(createRepositoryStateTools(deps).map((tool) => tool.name)).toEqual([
      CI_RUNS_TOOL_NAME,
      DEPLOY_STATE_TOOL_NAME,
      BASE_CHECKS_TOOL_NAME,
    ]);
  });
});
