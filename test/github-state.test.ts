import { describe, expect, it } from "vitest";
import { createGhRunner, createGhTool, type GhResult, type GhRunner } from "../src/github/gh.ts";
import {
  BASE_CHECKS_TOOL_NAME,
  CI_RUNS_TOOL_NAME,
  createBaseChecksTool,
  createCiRunsTool,
  createDeployStateTool,
  createRepositoryStateTools,
  DEPLOY_STATE_TOOL_NAME,
  deployStanding,
  type RepositoryStateDeps,
} from "../src/github/state.ts";

/** The commit the base branch stands on in these tests, and the commit production's build reports. */
const HEAD = "b".repeat(40);
const MERGED = "c".repeat(40);

/**
 * gh as these tools read it, stubbed at the command boundary: a command line in, what the runner would have answered
 * out. Nothing here reaches GitHub, and an unscripted command fails loudly rather than reading as an empty answer.
 */
class FakeGh {
  readonly lines: string[] = [];
  readonly scripted = new Map<string, GhResult>();

  run: GhRunner = async (line) => {
    this.lines.push(line);
    const answer = this.scripted.get(line);
    if (answer === undefined) throw new Error(`unscripted gh command: ${line}`);
    return { ...answer, command: line };
  };

  /** What one command answers: the JSON the runner would have read and printed. */
  ok(line: string, data: unknown): void {
    this.scripted.set(line, {
      command: line,
      exitCode: 0,
      stdout: JSON.stringify(data, null, 2),
      data,
    });
  }

  /** What GitHub answers for one read of the API. */
  api(path: string, body: unknown): void {
    this.ok(`gh api ${path}`, body);
  }

  /** What a command printed: a run view's lines, whose failure detail the wrappers keep. */
  prints(line: string, stdout: string): void {
    this.scripted.set(line, { command: line, exitCode: 0, stdout });
  }

  /** A command that failed, with GitHub's own words. */
  refuses(line: string, message: string, status = 404): void {
    this.scripted.set(line, {
      command: line,
      exitCode: 1,
      stdout: "",
      stderr: `gh: ${message} (HTTP ${status})`,
    });
  }

  ran(fragment: string): boolean {
    return this.lines.some((line) => line.includes(fragment));
  }
}

/** What the tools are told besides the runner: the repository, the base branch and production's commit. */
const deps = (
  gh: GhRunner,
  overrides: { readonly branch?: string; readonly deployed?: string } = {},
): RepositoryStateDeps => ({
  gh,
  repo: "acme/widgets",
  baseBranch: async () => overrides.branch ?? "main",
  deployedVersion: () => overrides.deployed ?? "",
});

const textOf = (output: readonly { readonly type: string; readonly text: string }[]): string =>
  output
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

/** The one read every ci_runs call makes first: the commit a ref names. */
const scriptRef = (gh: FakeGh, ref: string, sha: string): void =>
  gh.ok(`gh api /repos/acme/widgets/commits/${encodeURIComponent(ref)}`, { sha });

/** One run as GitHub's runs list reports it. */
const run = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  name: "CI",
  status: "completed",
  conclusion: "success",
  html_url: "https://github.com/acme/widgets/actions/runs/7",
  ...overrides,
});

/** The run list ci_runs reads: one command line, as the gh tool would run it. */
const scriptRuns = (gh: FakeGh, runs: readonly unknown[], sha = HEAD): void =>
  gh.ok(`gh run list --commit ${sha} --limit 20`, {
    total_count: runs.length,
    workflow_runs: runs,
  });

const EMPTY_RUNS: readonly never[] = [];

describe("ci_runs", () => {
  it("reads a green run set over the base branch by default", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "main", HEAD);
    scriptRuns(gh, [
      run(),
      run({ id: 8, name: "deploy", html_url: "https://github.com/acme/widgets/actions/runs/8" }),
    ]);

    const result = await createCiRunsTool(deps(gh.run)).execute({});
    expect(textOf(result.output)).toBe(
      [
        "Workflow runs for main (bbbbbbb):",
        "- CI completed, success · https://github.com/acme/widgets/actions/runs/7",
        "- deploy completed, success · https://github.com/acme/widgets/actions/runs/8",
      ].join("\n"),
    );
    expect(result.details.runs).toHaveLength(2);
    // Every read is one gh command line, and a run that passed opens no log.
    expect(gh.lines).toEqual([
      "gh api /repos/acme/widgets/commits/main",
      `gh run list --commit ${HEAD} --limit 20`,
    ]);
  });

  it("names the failing run's job, step, log end and test, through the same run view the gh tool runs", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "main", HEAD);
    scriptRuns(gh, [run({ conclusion: "failure" })]);
    gh.prints(
      "gh run view 7 --log-failed",
      [
        "CI completed, failure · https://github.com/acme/widgets/actions/runs/7",
        `commit ${HEAD}, event push`,
        "- test: completed, failure",
        '  step "pnpm test" failed',
        'failed job "test", step "pnpm test": test/supervisor.test.ts > the deploy alarm > reports once',
        "log (end):",
        "  2026-01-01T00:01:00Z AssertionError: expected 1 to be 2",
      ].join("\n"),
    );

    const result = await createCiRunsTool(deps(gh.run)).execute({});
    const text = textOf(result.output);

    expect(text).toContain("- CI completed, failure");
    expect(text).toContain('  step "pnpm test" failed');
    expect(text).toContain(
      '  failed job "test", step "pnpm test": test/supervisor.test.ts > the deploy alarm > reports once',
    );
    expect(text).toContain("AssertionError: expected 1 to be 2");
    expect(result.details.opened).toEqual([7]);
  });

  it("reads a queued run as queued, which is not a failure and opens no log", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "main", HEAD);
    scriptRuns(gh, [run({ status: "queued", conclusion: null })]);

    const result = await createCiRunsTool(deps(gh.run)).execute({});
    expect(textOf(result.output)).toBe(
      "Workflow runs for main (bbbbbbb):\n- CI queued, no conclusion yet (not a failure) · https://github.com/acme/widgets/actions/runs/7",
    );
    expect(gh.ran("gh run view")).toBe(false);
  });

  it("honours the ref it is given, and refuses one GitHub does not hold", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "superagent/chat-55", MERGED);
    scriptRuns(gh, [run()], MERGED);
    await createCiRunsTool(deps(gh.run)).execute({ ref: "superagent/chat-55" });
    expect(gh.lines[0]).toBe("gh api /repos/acme/widgets/commits/superagent%2Fchat-55");

    const missing = new FakeGh();
    missing.refuses(
      "gh api /repos/acme/widgets/commits/gone",
      "No commit found for SHA: gone",
      422,
    );
    const refused = textOf(
      (await createCiRunsTool(deps(missing.run)).execute({ ref: "gone" })).output,
    );
    expect(refused).toContain("exit 1");
    expect(refused).toContain("gh: No commit found for SHA: gone (HTTP 422)");
  });

  it("names a repository with no workflow as exactly that", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "main", HEAD);
    scriptRuns(gh, EMPTY_RUNS);
    expect(textOf((await createCiRunsTool(deps(gh.run)).execute({})).output)).toBe(
      "GitHub reports no workflow run for main (bbbbbbb): the repository has no workflow, or none ran for the commit it names. That is the state GitHub reported, not a refusal.",
    );
  });

  it("reports a read GitHub refused, never as no CI", async () => {
    const gh = new FakeGh();
    scriptRef(gh, "main", HEAD);
    gh.refuses(`gh run list --commit ${HEAD} --limit 20`, "API rate limit exceeded", 403);

    const text = textOf((await createCiRunsTool(deps(gh.run)).execute({})).output);
    expect(text).toContain("$ gh run list");
    expect(text).toContain("gh: API rate limit exceeded (HTTP 403)");
    expect(text).not.toContain("no workflow run");
  });
});

describe("base_checks", () => {
  const checks = (gh: FakeGh, runs: readonly unknown[], ref = "main"): void =>
    gh.api(`/repos/acme/widgets/commits/${ref}/check-runs?per_page=100`, {
      total_count: runs.length,
      check_runs: runs,
    });

  const check = (overrides: Record<string, unknown> = {}) => ({
    name: "test",
    status: "completed",
    conclusion: "success",
    html_url: "https://github.com/acme/widgets/runs/11",
    ...overrides,
  });

  it("reads green checks on the base branch by default", async () => {
    const gh = new FakeGh();
    checks(gh, [check(), check({ name: "check" })]);
    const result = await createBaseChecksTool(deps(gh.run)).execute({});

    expect(textOf(result.output)).toBe(
      "main is green: 2 checks, every one completed as success, neutral or skipped.",
    );
    expect(result.details.green).toBe(true);
    expect(gh.lines).toEqual(["gh api /repos/acme/widgets/commits/main/check-runs?per_page=100"]);
  });

  it("reads checks that have not finished as not finished, not as failed", async () => {
    const gh = new FakeGh();
    checks(gh, [check(), check({ name: "check", status: "in_progress", conclusion: null })]);
    expect(textOf((await createBaseChecksTool(deps(gh.run)).execute({})).output)).toBe(
      "The checks on main have not finished: 1 of 2 still queued or running, and none has failed.",
    );
  });

  it("names the failing check, the run behind it and the failing test its log names", async () => {
    const gh = new FakeGh();
    checks(gh, [
      check(),
      check({
        name: "test",
        conclusion: "failure",
        details_url: "https://github.com/acme/widgets/actions/runs/7/job/12",
      }),
    ]);
    gh.prints(
      "gh run view 7 --log-failed",
      [
        "CI completed, failure · https://github.com/acme/widgets/actions/runs/7",
        "- test: completed, failure",
        '  step "pnpm test" failed',
        'failed job "test", step "pnpm test": FAIL app/calls.test.contract > the capsule',
        "log (end):",
        "  ✗ names the failing test",
      ].join("\n"),
    );

    const result = await createBaseChecksTool(deps(gh.run)).execute({});
    const text = textOf(result.output);

    expect(text).toContain("main is not green: 1 of 2 checks failed.");
    expect(text).toContain("- test: completed, failure · https://github.com/acme/widgets/runs/11");
    expect(text).toContain(
      '  failed job "test", step "pnpm test": FAIL app/calls.test.contract > the capsule',
    );
    expect(result.details.green).toBe(false);
    // The run behind the check is opened through the gh tool's own command, and only once.
    expect(gh.lines.filter((line) => line === "gh run view 7 --log-failed")).toHaveLength(1);
  });

  it("uses a check's own summary when no workflow run stands behind it", async () => {
    const gh = new FakeGh();
    checks(gh, [
      check({
        name: "Devin Review",
        conclusion: "failure",
        details_url: "https://example.com/review",
        output: { title: "3 findings", summary: "review the plan" },
      }),
    ]);
    const text = textOf((await createBaseChecksTool(deps(gh.run)).execute({})).output);
    expect(text).toContain("- Devin Review: completed, failure");
    expect(text).toContain("Devin Review's own summary: 3 findings: review the plan");
    expect(gh.ran("gh run view")).toBe(false);
  });

  it("names a ref with no check run as one as one, and reports a read GitHub refused", async () => {
    const gh = new FakeGh();
    checks(gh, EMPTY_RUNS);
    expect(textOf((await createBaseChecksTool(deps(gh.run)).execute({})).output)).toBe(
      "GitHub reports no check run for main: the repository has no workflow that checks it, or none ran for the commit it names. That is not the same as green, and it is not a refusal.",
    );

    const refused = new FakeGh();
    refused.refuses(
      "gh api /repos/acme/widgets/commits/main/check-runs?per_page=100",
      "Bad credentials",
      401,
    );
    expect(textOf((await createBaseChecksTool(deps(refused.run)).execute({})).output)).toContain(
      "gh: Bad credentials (HTTP 401)",
    );
  });
});

describe("deploy_state", () => {
  const scriptBase = (gh: FakeGh, sha = HEAD): void =>
    gh.api("/repos/acme/widgets/branches/main", { name: "main", commit: { sha } });
  const scriptCompare = (gh: FakeGh, body: unknown, deployed = "older01"): void =>
    gh.api(`/repos/acme/widgets/compare/${deployed}...${HEAD}`, body);

  it("reads a base branch that is newer as a deploy that did not land, and names which is newer", async () => {
    const gh = new FakeGh();
    scriptBase(gh);
    scriptCompare(gh, { status: "ahead", ahead_by: 2, behind_by: 0, total_commits: 2 });
    gh.api(`/repos/acme/widgets/actions/runs?head_sha=older01&per_page=20`, {
      total_count: 1,
      workflow_runs: [run({ name: "deploy" })],
    });

    const result = await createDeployStateTool(deps(gh.run, { deployed: "older01" })).execute({});
    const text = textOf(result.output);

    expect(text).toContain(
      "The deployed build older01 is older than the base branch main's head (bbbbbbb), which is newer by 2 commits: the build does not contain it, so a deploy of it did not land.",
    );
    expect(text).toContain(
      "Workflow runs covering the deployed commit older01: deploy completed, success · https://github.com/acme/widgets/actions/runs/7.",
    );
    expect(result.details).toMatchObject({ standing: "older", commits: 2 });
  });

  it("reads a build that contains the base branch's head as the deploy that landed", async () => {
    const gh = new FakeGh();
    scriptBase(gh);
    gh.api(`/repos/acme/widgets/compare/${"a".repeat(12)}...${HEAD}`, {
      status: "behind",
      ahead_by: 0,
      behind_by: 3,
    });
    gh.api(`/repos/acme/widgets/actions/runs?head_sha=${"a".repeat(12)}&per_page=20`, {
      total_count: 0,
      workflow_runs: [],
    });

    const text = textOf(
      (await createDeployStateTool(deps(gh.run, { deployed: "a".repeat(12) })).execute({})).output,
    );
    expect(text).toContain("contains the base branch main's head (bbbbbbb): the deploy landed");
    expect(text).toContain("No workflow run covers the deployed commit aaaaaaa");
  });

  it("places the deployed build against a commit the caller names, without reading a branch", async () => {
    const gh = new FakeGh();
    gh.api(`/repos/acme/widgets/compare/older01...${MERGED}`, { status: "ahead", ahead_by: 1 });
    gh.api(`/repos/acme/widgets/actions/runs?head_sha=older01&per_page=20`, {
      total_count: 0,
      workflow_runs: [],
    });

    const text = textOf(
      (
        await createDeployStateTool(deps(gh.run, { deployed: "older01" })).execute({
          commit: MERGED,
        })
      ).output,
    );
    expect(text).toContain(
      "is older than the commit you named (ccccccc), which is newer by 1 commit",
    );
    expect(gh.ran("/branches/")).toBe(false);
  });

  it("claims nothing when the tag cannot be placed, and keeps the command's own words", async () => {
    const gh = new FakeGh();
    scriptBase(gh);
    gh.refuses(`gh api /repos/acme/widgets/compare/deadbee...${HEAD}`, "Not Found", 404);
    gh.api("/repos/acme/widgets/actions/runs?head_sha=deadbee&per_page=20", {
      total_count: 0,
      workflow_runs: [],
    });

    const text = textOf(
      (await createDeployStateTool(deps(gh.run, { deployed: "deadbee" })).execute({})).output,
    );
    expect(text).toContain(
      "GitHub cannot place the deployed build deadbee against the base branch main's head (bbbbbbb)",
    );
    expect(text).toContain("so nothing is claimed about whether a deploy landed");
    expect(text).toContain("gh: Not Found (HTTP 404)");
    expect(text).not.toContain("did not land");
  });

  it("reports the runs read it was refused, never as no deploy workflow", async () => {
    const gh = new FakeGh();
    scriptBase(gh);
    scriptCompare(gh, { status: "behind", behind_by: 1 }, "a".repeat(12));
    gh.refuses(
      `gh api /repos/acme/widgets/actions/runs?head_sha=${"a".repeat(12)}&per_page=20`,
      "API rate limit exceeded",
      403,
    );

    const text = textOf(
      (await createDeployStateTool(deps(gh.run, { deployed: "a".repeat(12) })).execute({})).output,
    );
    expect(text).toContain("The workflow runs covering the deployed commit could not be read:");
    expect(text).toContain("gh: API rate limit exceeded (HTTP 403)");
    expect(text).not.toContain("No workflow run covers");
  });

  it("says a build with no version tag cannot be placed at all", async () => {
    const gh = new FakeGh();
    expect(textOf((await createDeployStateTool(deps(gh.run)).execute({})).output)).toBe(
      "The deployed Worker reports no commit, because its build carries no version tag, so nothing can be placed against the base branch.",
    );
    expect(gh.lines).toEqual([]);
  });
});

/** One gh answer for the comparison, as the runner gives it. */
const compareAnswer = (gh: FakeGh, base: string, head: string, body: unknown): void =>
  gh.api(`/repos/acme/widgets/compare/${base}...${head}`, body);

describe("deployStanding", () => {
  it("reads GitHub's own comparison: which side is ahead, and by how much", async () => {
    const gh = new FakeGh();
    compareAnswer(gh, "older01", MERGED, { status: "ahead", ahead_by: 2 });
    compareAnswer(gh, MERGED, "older01", { status: "behind", behind_by: 2 });

    expect(await deployStanding(gh.run, "acme/widgets", "older01", MERGED)).toEqual({
      standing: "older",
      commits: 2,
    });
    expect(await deployStanding(gh.run, "acme/widgets", MERGED, "older01")).toEqual({
      standing: "landed",
      commits: 0,
    });
    // An abbreviation of the other is the same commit, without a command.
    expect(await deployStanding(gh.run, "acme/widgets", MERGED, MERGED.slice(0, 12))).toEqual({
      standing: "landed",
      commits: 0,
    });
    expect(await deployStanding(gh.run, "acme/widgets", "", MERGED)).toEqual({
      standing: "unknown",
      commits: 0,
    });
  });

  it("claims nothing when the comparison diverges or GitHub refuses it", async () => {
    const gh = new FakeGh();
    compareAnswer(gh, "older01", MERGED, { status: "diverged", ahead_by: 1, behind_by: 1 });
    compareAnswer(gh, "gone0001", MERGED, { status: "unknown" });
    gh.refuses(`gh api /repos/acme/widgets/compare/gone0001...${MERGED}`, "Not Found", 404);

    expect(await deployStanding(gh.run, "acme/widgets", "older01", MERGED)).toEqual({
      standing: "unknown",
      commits: 0,
    });
    const refused = await deployStanding(gh.run, "acme/widgets", "gone0001", MERGED);
    expect(refused.standing).toBe("unknown");
    expect(refused.refusal).toContain("gh: Not Found (HTTP 404)");
  });
});

describe("without GitHub configured", () => {
  it("refuses plainly, rather than reading it as no CI, no checks and no deploy", async () => {
    // The runner over a session with no GitHub: the one seam every read below goes through.
    const gh = createGhRunner({ api: undefined, repo: "acme/widgets" });
    const at = deps(gh, { deployed: MERGED });
    const refusal = /GitHub is not configured for this session, so no gh command can read anything/;

    expect(createRepositoryStateTools(at).map((tool) => tool.name)).toEqual([
      CI_RUNS_TOOL_NAME,
      DEPLOY_STATE_TOOL_NAME,
      BASE_CHECKS_TOOL_NAME,
    ]);
    await expect(createCiRunsTool(at).execute({})).rejects.toThrow(refusal);
    await expect(createBaseChecksTool(at).execute({})).rejects.toThrow(refusal);
    await expect(createDeployStateTool(at).execute({})).rejects.toThrow(refusal);
    await expect(
      createGhTool(gh).execute({ command: "gh api /repos/acme/widgets/commits/main" }),
    ).rejects.toThrow(refusal);
  });
});
