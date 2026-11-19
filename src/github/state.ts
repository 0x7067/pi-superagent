import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
  type CheckRunSummary,
  type GitHubPort,
  type WorkflowJob,
  type WorkflowRun,
} from "./client.ts";

export const CI_RUNS_TOOL_NAME = "ci_runs";
export const DEPLOY_STATE_TOOL_NAME = "deploy_state";
export const BASE_CHECKS_TOOL_NAME = "base_checks";

/**
 * The GitHub reads these tools make: the runs and checks of a ref, a job's log, and how two commits stand. They take
 * this rather than the whole port, so a look reads exactly what its question needs and nothing else.
 */
export type StateReads = Pick<
  GitHubPort,
  "workflowRuns" | "runJobs" | "jobLog" | "checkRuns" | "compareCommits" | "branchHead"
>;

/** How many runs one look lists, how many failures it opens, and how much of a log it keeps: one answer, bounded. */
export const RUNS_LISTED = 20;
const FAILURES_READ = 2;
const LOG_LINES = 25;
const LOG_CHARS = 1600;

/** The workflow conclusions that mean a run or job failed; every other value ended or is still going. */
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

const isFailed = (conclusion: string | null): boolean =>
  conclusion !== null && FAILED.has(conclusion);

/** Whether a run or check has ended: a status without a conclusion is still queued, running or waiting. */
const hasEnded = (conclusion: string | null): boolean => conclusion !== null && conclusion !== "";

/** Whether two commit names are the same commit: equal, or one the other's abbreviation. */
export const sameCommit = (left: string, right: string): boolean => {
  const one = left.trim().toLowerCase();
  const other = right.trim().toLowerCase();
  if (one === "" || other === "") return false;
  if (one === other) return true;
  return one.length >= 7 && other.length >= 7 && (one.startsWith(other) || other.startsWith(one));
};

/**
 * How the build production serves stands to a commit, told by ancestry rather than by string equality: which of the
 * two contains the other, and how many commits apart they are.
 */
export type DeployStanding = {
  /**
   * `landed`: the build contains the commit, or is it, so a deploy of it reached production. `older`: the commit is
   * not in the build and is newer than it, by `commits`. `unknown`: GitHub cannot place them — a tag naming no
   * commit of this repository, a comparison it refuses, or two lines that contain neither — so nothing is claimed.
   */
  readonly standing: "landed" | "older" | "unknown";
  /** How many commits newer the commit is than the build, when `standing` is `older`; otherwise 0. */
  readonly commits: number;
};

/**
 * How production's build stands to a commit, asked of GitHub rather than remembered, and read the same way by the
 * deploy tool a person calls and by the supervisor's own deploy alarm, so the two cannot disagree.
 *
 * A comparison answers with the commits one side has that the other lacks, so an empty answer in the direction of the
 * build is ancestry: the build serving a commit it contains is the one state that is evidence of a deploy that did not
 * land or was rolled back, and everything else — an unreadable tag or commit among them — is no evidence, and so
 * nothing a person hears.
 */
export async function deployStanding(
  github: Pick<GitHubPort, "compareCommits">,
  deployed: string,
  commit: string,
): Promise<DeployStanding> {
  if (deployed === "" || commit === "") return { standing: "unknown", commits: 0 };
  // An abbreviation of the other is the same commit: GitHub would answer an empty comparison, but no call is needed.
  if (sameCommit(deployed, commit)) return { standing: "landed", commits: 0 };
  try {
    // The commits the build serving now has that the commit lacks: none means the build contains the commit.
    const newer = await github.compareCommits(deployed, commit);
    if (newer.length === 0) return { standing: "landed", commits: 0 };
    // The commits the commit has that the build serving now lacks: none means the commit is the newer of the two.
    return (await github.compareCommits(commit, deployed)).length === 0
      ? { standing: "older", commits: newer.length }
      : { standing: "unknown", commits: 0 };
  } catch {
    return { standing: "unknown", commits: 0 };
  }
}

/** The markers a test runner puts before the name of a failing test, in the log it writes. */
const FAILED_TEST = /^(?:FAIL|✗|✕|×|❯)\s+(\S.{0,200})$/;

/** The timestamp a downloaded log puts at the start of every line, which is not part of what the line says. */
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/u;

/** The first failing test a job's log names, or `undefined` when the log names none. */
export function failingTestOf(log: string): string | undefined {
  for (const line of log.split(/\r?\n/u)) {
    const found = FAILED_TEST.exec(line.trim().replace(LOG_TIMESTAMP, ""));
    if (found?.[1] !== undefined) return found[1].trim();
  }
  return undefined;
}

/** The end of a job's log, bounded to the last lines that say what failed. */
export function logExcerpt(log: string, lines = LOG_LINES, chars = LOG_CHARS): string {
  const tail = log
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .slice(-lines)
    .join("\n");
  return tail.length > chars ? tail.slice(-chars) : tail;
}

/** What a failed run or check says: the job and step that failed, the test its log names, and the log's end. */
export type JobFailure = {
  readonly job?: string;
  readonly step?: string;
  readonly test?: string;
  /** The end of the job's log, or the check's own summary when no job log stands behind it. */
  readonly excerpt?: string;
  /** Where the excerpt came from: the job's log, or the check's own words. */
  readonly from?: "log" | "summary";
};

/** One job's failure, with its log read once and bounded; a log GitHub no longer holds adds nothing. */
async function jobFailure(github: StateReads, job: WorkflowJob): Promise<JobFailure> {
  const step = (job.steps.find((each) => isFailed(each.conclusion)) ?? job.steps.at(-1))?.name;
  const log = await github.jobLog(job.id);
  const test = log === null ? undefined : failingTestOf(log);
  return {
    job: job.name,
    ...(step === undefined ? {} : { step }),
    ...(test === undefined ? {} : { test }),
    ...(log === null ? {} : { excerpt: logExcerpt(log), from: "log" as const }),
  };
}

/** The failing job of a run: the first of its jobs that failed, read through `jobFailure`. */
async function runFailure(github: StateReads, run: WorkflowRun): Promise<JobFailure | undefined> {
  const failed = (await github.runJobs(run.id)).find((job) => isFailed(job.conclusion));
  return failed === undefined ? undefined : jobFailure(github, failed);
}

/** The failure behind one check run: its own job's log, or its own summary when no job stands behind it. */
async function checkFailure(github: StateReads, check: CheckRunSummary): Promise<JobFailure> {
  const log = check.jobId === undefined ? null : await github.jobLog(check.jobId);
  const test = log === null ? undefined : failingTestOf(log);
  const excerpt = log === null ? check.detail : logExcerpt(log);
  return {
    job: check.name,
    ...(test === undefined ? {} : { test }),
    ...(excerpt === undefined || excerpt === ""
      ? {}
      : { excerpt, from: log === null ? ("summary" as const) : ("log" as const) }),
  };
}

/** How a run stands in words: a run with no conclusion yet is queued or running, which is not a failure. */
const runWords = (run: { readonly status: string; readonly conclusion: string | null }): string =>
  hasEnded(run.conclusion)
    ? `${run.status}, ${run.conclusion}`
    : `${run.status}, no conclusion yet (not a failure)`;

/** The lines that name a failure: what failed, and the end of the log that says so. */
const failureLines = (failure: JobFailure, indent: string): readonly string[] => [
  `${indent}failed job ${failure.job === undefined ? "(unnamed)" : JSON.stringify(failure.job)}${failure.step === undefined ? "" : `, step ${JSON.stringify(failure.step)}`}${failure.test === undefined ? "" : `: ${failure.test}`}`,
  ...(failure.excerpt === undefined
    ? []
    : [
        `${indent}${failure.from === "summary" ? "its own summary" : "log (end)"}:`,
        ...failure.excerpt.split("\n").map((line) => `${indent}  ${line}`),
      ]),
];

/** The short name of a commit, as a report names it. */
const short = (sha: string): string => sha.slice(0, 7);

/** Why a read refused, in plain words: never as an empty state, because a refusal is not "there is nothing". */
const refused = (what: string, error: unknown): Error =>
  new Error(
    `GitHub could not read ${what}: ${error instanceof Error ? error.message : String(error)}. Nothing is known about it, which is not the same as there being nothing.`,
  );

/** The GitHub reads these tools make, and what only the deployment knows: its base branch and its own commit. */
export type RepositoryStateDeps = {
  /** The bot's own GitHub access, as `gh` is signed in for a worker; absent where the session serves no repository. */
  readonly github: StateReads | undefined;
  /** The base branch the repository's configuration names now. */
  readonly baseBranch: () => Promise<string>;
  /** The commit the deployed Worker runs, as its own version tag reports it; "" when its build carries none. */
  readonly deployedVersion: () => string;
};

/** The reads, or a plain refusal: a session without GitHub says so rather than reporting no CI. */
function reads(deps: RepositoryStateDeps): StateReads {
  if (deps.github === undefined) {
    throw new Error(
      "GitHub is not configured for this session, so no CI run, check or deploy state can be read. That says nothing about whether the repository has any.",
    );
  }
  return deps.github;
}

/** One check as a tool's details report it. */
const checkWords = (check: CheckRunSummary) => ({
  name: check.name,
  status: check.status,
  conclusion: check.conclusion,
  url: check.url,
});

/** The ref a tool reads: the one it was given, or the base branch the repository's configuration names now. */
const refOf = async (args: { readonly ref?: string }, deps: RepositoryStateDeps): Promise<string> =>
  args.ref === undefined || args.ref.trim() === "" ? await deps.baseBranch() : args.ref.trim();

/**
 * Read the workflow runs of a commit or branch: what GitHub holds for it, and what a failure said.
 *
 * The list is read for the commit the ref names now, and a failed run is opened once: its failing job and step, the
 * failing test its log names, and the end of that log. Nothing is polled and nothing is written.
 */
export const createCiRunsTool = (deps: RepositoryStateDeps) =>
  ({
    name: CI_RUNS_TOOL_NAME,
    description:
      "Read the workflow runs of a commit or branch in this repository, as the bot's own GitHub account sees them: " +
      "each run's workflow, status, conclusion and URL, and for a failed run the job and step that failed with a " +
      "bounded end of its log. Use it to answer whether a commit's or branch's checks passed, whether a run is still " +
      "queued or running (which is not a failure), and what a failure said, instead of reading CI state from a work " +
      "item, its report or a version tag. The list covers the commit the ref names now, and defaults to the base " +
      "branch. Output is bounded. A refusal or a rate limit is reported as one, never as no CI; with GitHub not " +
      "configured the tool refuses and says so.",
    parameters: obj({
      ref: opt(
        str({ description: "Branch, tag or commit to read the runs of; default the base branch" }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const github = reads(deps);
      const ref = await refOf(args as { ref?: string }, deps);
      let runs: readonly WorkflowRun[];
      try {
        runs = await github.workflowRuns(ref);
      } catch (error) {
        throw refused(`the workflow runs of ${ref}`, error);
      }
      if (runs.length === 0) {
        return {
          output: [
            {
              type: "text" as const,
              text: `GitHub reports no workflow run for ${ref}: the repository has no workflow, or none ran for the commit it names. That is the state GitHub reported, not a refusal.`,
            },
          ],
          details: { ref, runs: [], failures: [] },
        };
      }
      const shown = runs.slice(0, RUNS_LISTED);
      const lines: string[] = [`Workflow runs for ${ref}:`];
      const failures: Array<JobFailure & { readonly run: string }> = [];
      let opened = 0;
      for (const run of shown) {
        lines.push(`- ${run.workflow}: ${runWords(run)} · ${run.url}`);
        if (!isFailed(run.conclusion) || opened >= FAILURES_READ) continue;
        opened++;
        try {
          const failure = await runFailure(github, run);
          if (failure === undefined) continue;
          failures.push({ ...failure, run: run.workflow });
          lines.push(...failureLines(failure, "  "));
        } catch (error) {
          lines.push(
            `  its failing job could not be read: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (runs.length > shown.length)
        lines.push(`…and ${runs.length - shown.length} more run(s) GitHub holds for that commit.`);
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          ref,
          runs: shown.map((run) => ({
            workflow: run.workflow,
            status: run.status,
            conclusion: run.conclusion,
            url: run.url,
          })),
          failures,
        },
      };
    },
  }) satisfies ToolRegistration;

/**
 * Read whether the deployed build landed: the commit this Worker's deployment reports, placed on the base branch's
 * history by ancestry, and the workflow runs covering that commit.
 *
 * It says what it compares: the version tag's commit against the base branch's head (or against a commit the caller
 * names), by asking GitHub which of the two contains the other and how many commits apart they are — never by
 * comparing the two strings. An unreadable tag, a comparison GitHub refuses, or two lines that contain neither is
 * reported as no evidence, so nothing is claimed either way. A repository with no workflow for that commit is named
 * as exactly that: the version tag is then the only evidence.
 */
export const createDeployStateTool = (deps: RepositoryStateDeps) =>
  ({
    name: DEPLOY_STATE_TOOL_NAME,
    description:
      "Read whether the deployed build landed, as the bot's own GitHub account sees it: the commit this deployment " +
      "reports (its version tag) placed against the base branch's head — or against a commit you name, such as a " +
      "merge — by ancestry: which of the two contains the other and how many commits apart, never by comparing the " +
      "two strings. It also names the workflow runs covering the deployed commit, so a deploy run's own result is " +
      "readable. Use it before saying a deploy did not land, was rolled back, or is behind, instead of reasoning from " +
      "a work item's stored commit or a version tag's look. A version tag that names no commit, a comparison GitHub " +
      "refuses, or a commit the base branch does not contain is reported as no evidence, and a repository with no " +
      "workflow for the deployed commit is named as such rather than guessed at.",
    parameters: obj({
      commit: opt(
        str({
          description:
            "The commit to place the deployed build against, such as a merge commit; default the base branch's head",
        }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const github = reads(deps);
      const { commit } = args as { commit?: string };
      const tag = deps.deployedVersion();
      const lines: string[] = [];
      if (tag === "") {
        lines.push(
          "The deployed Worker reports no commit, because its build carries no version tag, so nothing can be placed against the base branch.",
        );
        return {
          output: [{ type: "text" as const, text: lines.join("\n") }],
          details: {
            deployed: "",
            commit: commit ?? null,
            standing: "unknown",
            commits: 0,
          },
        };
      }
      const branch = commit === undefined || commit.trim() === "" ? await deps.baseBranch() : "";
      let target = commit?.trim() ?? "";
      if (branch !== "") {
        try {
          const head = await github.branchHead(branch);
          if (head === null) {
            lines.push(
              `GitHub has no branch ${branch}, so the deployed build ${short(tag)} cannot be placed against the base branch.`,
            );
          } else {
            target = head;
          }
        } catch (error) {
          throw refused(`the base branch ${branch}`, error);
        }
      }
      const where = branch === "" ? "the commit you named" : `the base branch ${branch}'s head`;
      let standing: DeployStanding = { standing: "unknown", commits: 0 };
      if (target !== "") {
        standing = sameCommit(tag, target)
          ? { standing: "landed", commits: 0 }
          : await deployStanding(github, tag, target);
        if (standing.standing === "landed") {
          lines.push(
            `The deployed build ${short(tag)} contains ${where} (${short(target)}): the deploy landed, and the build is that commit or a newer one.`,
          );
        } else if (standing.standing === "older") {
          lines.push(
            `The deployed build ${short(tag)} is older than ${where} (${short(target)}), which is newer by ${standing.commits} ${standing.commits === 1 ? "commit" : "commits"}: the build does not contain it, so a deploy of it did not land.`,
          );
        } else {
          lines.push(
            `GitHub cannot place the deployed build ${short(tag)} against ${where} (${short(target)}) — a version tag that names no commit of this repository, a comparison GitHub refuses, or two lines that contain neither — so nothing is claimed about whether a deploy landed.`,
          );
        }
      }
      // The runs covering the deployed commit: the deploy workflow's own result, and a repository with no workflow at
      // all named as such. A refusal here is reported, never turned into "no deploy workflow".
      try {
        const runs = (await github.workflowRuns(tag)).slice(0, RUNS_LISTED);
        lines.push(
          runs.length === 0
            ? `No workflow run covers the deployed commit ${short(tag)}: this repository has no workflow that made it, so the version tag is the only evidence of the deploy.`
            : `Workflow runs covering the deployed commit ${short(tag)}: ${runs
                .map((run) => `${run.workflow} ${runWords(run)} · ${run.url}`)
                .join("; ")}.`,
        );
      } catch (error) {
        lines.push(
          `The workflow runs covering the deployed commit ${short(tag)} could not be read: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          deployed: tag,
          commit: target === "" ? null : target,
          standing: standing.standing,
          commits: standing.commits,
        },
      };
    },
  }) satisfies ToolRegistration;

/**
 * Read the checks of a ref, the base branch by default: whether they are green, which are still running, and — for a
 * failing one — the failing test its job's log names, with a bounded end of that log.
 *
 * A ref with no check run at all is named as that: a repository with no workflow, or none running for that commit,
 * which is not the same as green and not the same as a refusal.
 */
export const createBaseChecksTool = (deps: RepositoryStateDeps) =>
  ({
    name: BASE_CHECKS_TOOL_NAME,
    description:
      "Read whether a branch's or commit's own checks are green, as the bot's own GitHub account sees them: the base " +
      "branch by default, which a pull request's checks do not answer. It names each failing check and the failing " +
      "test its log names, with a bounded end of that log, and says plainly when checks are still queued or running " +
      "(not green yet, not failed). Use it to answer whether main is healthy, instead of guessing it from an " +
      "unrelated pull request's red check. A refusal or a rate limit is reported as one, never as a green branch or " +
      "as no checks.",
    parameters: obj({
      ref: opt(
        str({
          description: "Branch, tag or commit to read the checks of; default the base branch",
        }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const github = reads(deps);
      const ref = await refOf(args as { ref?: string }, deps);
      let checks: readonly CheckRunSummary[];
      try {
        checks = await github.checkRuns(ref);
      } catch (error) {
        throw refused(`the checks of ${ref}`, error);
      }
      if (checks.length === 0) {
        return {
          output: [
            {
              type: "text" as const,
              text: `GitHub reports no check run for ${ref}: the repository has no workflow that checks it, or none ran for the commit it names. That is not the same as green, and it is not a refusal.`,
            },
          ],
          details: { ref, green: false, checks: [] },
        };
      }
      const failing = checks.filter((check) => isFailed(check.conclusion));
      const waiting = checks.filter((check) => !hasEnded(check.conclusion));
      const lines: string[] = [];
      const failures: Array<JobFailure & { readonly check: string }> = [];
      if (failing.length === 0 && waiting.length === 0) {
        lines.push(
          `${ref} is green: ${checks.length} ${checks.length === 1 ? "check" : "checks"}, every one completed as success, neutral or skipped.`,
        );
      } else if (failing.length === 0) {
        lines.push(
          `The checks on ${ref} have not finished: ${waiting.length} of ${checks.length} still queued or running, and none has failed.`,
        );
      } else {
        lines.push(
          `${ref} is not green: ${failing.length} of ${checks.length} ${checks.length === 1 ? "check" : "checks"} failed.`,
        );
        let opened = 0;
        for (const check of failing) {
          lines.push(`- ${check.name}: ${runWords(check)} · ${check.url}`);
          if (opened >= FAILURES_READ) continue;
          opened++;
          try {
            const failure = await checkFailure(github, check);
            failures.push({ ...failure, check: check.name });
            lines.push(...failureLines(failure, "  "));
          } catch (error) {
            lines.push(
              `  its failing job's log could not be read: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (waiting.length > 0)
          lines.push(`${waiting.length} other check(s) are still queued or running.`);
      }
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          ref,
          green: failing.length === 0 && waiting.length === 0,
          checks: checks.map(checkWords),
          ...(failures.length === 0 ? {} : { failures }),
        },
      };
    },
  }) satisfies ToolRegistration;

/** The three reads of this repository's own state, as the main agent calls them. */
export const createRepositoryStateTools = (
  deps: RepositoryStateDeps,
): readonly ToolRegistration[] => [
  createCiRunsTool(deps),
  createDeployStateTool(deps),
  createBaseChecksTool(deps),
];
