import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
  createGhRunner,
  type GhResult,
  type GhRunner,
  ghAnswer,
  hasEnded,
  isFailed,
  sameCommit,
  shortCommit,
  stateWords,
} from "./gh.ts";
import type { GitHubPort } from "./client.ts";

export const CI_RUNS_TOOL_NAME = "ci_runs";
export const DEPLOY_STATE_TOOL_NAME = "deploy_state";
export const BASE_CHECKS_TOOL_NAME = "base_checks";

/** How many runs a look lists, and how many failures it opens: one answer, bounded. */
export const RUNS_LISTED = 20;
const FAILURES_READ = 2;

/** One check run as GitHub reports it. */
type CheckRun = {
  readonly name: string;
  readonly status: string;
  readonly conclusion: unknown;
  readonly url: string;
  readonly detail?: string;
  readonly runId?: number;
};

/** One workflow run: the little a list or a failure needs from GitHub's own answer. */
type Run = {
  readonly id?: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: unknown;
  readonly url: string;
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** One run as the list shows it. */
const runOf = (run: unknown): Run => ({
  ...(typeof field(run, "id") === "number" ? { id: field(run, "id") as number } : {}),
  name: text(field(run, "name")),
  status: text(field(run, "status")),
  conclusion: field(run, "conclusion"),
  url: text(field(run, "html_url")),
});

const runsOf = (data: unknown): readonly Run[] => items(field(data, "workflow_runs")).map(runOf);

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
  /** What the command itself said when it could not answer, so a caller can report GitHub's own words. */
  readonly refusal?: string;
};

/**
 * How production's build stands to a commit, read the same way by the `deploy_state` tool and by the supervisor's own
 * deploy alarm, so the two cannot disagree: both run `gh api … /compare` through the session's one gh runner.
 *
 * GitHub's own comparison answers with the commits one side has that the other lacks, and which side is ahead:
 * `behind` means the build contains the commit — the deploy landed — `ahead` means the commit is newer than the
 * build by `ahead_by` commits, which is the one state a deploy that did not land, or a rollback, leaves behind, and
 * `diverged` or a refusal is no evidence either way, so nothing is claimed.
 */
export async function deployStanding(
  gh: GhRunner,
  repo: string,
  deployed: string,
  commit: string,
): Promise<DeployStanding> {
  if (deployed === "" || commit === "") return { standing: "unknown", commits: 0 };
  // An abbreviation of the other is the same commit: no call is needed to know the build contains it.
  if (sameCommit(deployed, commit)) return { standing: "landed", commits: 0 };
  let compared: GhResult;
  try {
    compared = await gh(
      `gh api /repos/${repo}/compare/${encodeURIComponent(deployed)}...${encodeURIComponent(commit)}`,
    );
  } catch {
    // A path that cannot run at all — GitHub is not configured for this session — is no evidence either way, and a
    // caller that must speak has already reported the refusal on its own first read.
    return { standing: "unknown", commits: 0 };
  }
  if (compared.exitCode !== 0)
    return { standing: "unknown", commits: 0, refusal: ghAnswer(compared) };
  const status = text(field(compared.data, "status"));
  const ahead = field(compared.data, "ahead_by");
  if (status === "behind" || status === "identical") return { standing: "landed", commits: 0 };
  if (status === "ahead")
    return {
      standing: "older",
      commits: typeof ahead === "number" && ahead > 0 ? ahead : 1,
    };
  return { standing: "unknown", commits: 0 };
}

/** The reads a wrapper makes, and what only the deployment knows: its base branch and its own commit. */
export type RepositoryStateDeps = {
  /** The session's one gh runner: every read here is one of its command lines. */
  readonly gh: GhRunner;
  /** `owner/name` of the repository this session serves. */
  readonly repo: string;
  /** The base branch the repository's configuration names now. */
  readonly baseBranch: () => Promise<string>;
  /** The commit the deployed Worker runs, as its own version tag reports it; "" when its build carries none. */
  readonly deployedVersion: () => string;
};

/** The gh runner these tools use, on the session's own GitHub access. */
export const stateGhRunner = (options: {
  readonly github: GitHubPort | undefined;
  readonly repo: string | undefined;
}): GhRunner => createGhRunner({ api: options.github?.api, repo: options.repo ?? "" });

/** The ref a tool reads: the one it was given, or the base branch the repository's configuration names now. */
const refOf = async (args: { readonly ref?: string }, deps: RepositoryStateDeps): Promise<string> =>
  args.ref === undefined || args.ref.trim() === "" ? await deps.baseBranch() : args.ref.trim();

/** The full commit a ref names, or the refused command that says why it could not be read. */
async function resolveCommit(
  deps: RepositoryStateDeps,
  ref: string,
): Promise<{ readonly sha: string } | { readonly refused: string }> {
  const found = await deps.gh(`gh api /repos/${deps.repo}/commits/${encodeURIComponent(ref)}`);
  // A commit GitHub does not hold is reported as the command's own refusal, never as a commit without runs.
  if (found.exitCode !== 0 || found.data === undefined) return { refused: ghAnswer(found) };
  return { sha: text(field(found.data, "sha")) };
}

/** The lines that name a failure: what failed, and the end of the log that says so. */
const failureDetail = (result: GhResult): readonly string[] =>
  result.stdout
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("failed job ") ||
        line.startsWith("step ") ||
        line.startsWith("log (end):") ||
        line.startsWith("  "),
    )
    .map((line) => `  ${line}`);

/**
 * Read the workflow runs of a commit or branch, and what a failed run said.
 *
 * Every read is one `gh` command line through the session's runner: the ref is resolved to its commit, the runs of
 * that commit are listed, and the first failed runs are opened with `gh run view --log-failed`, which names the
 * failing job and step and keeps the end of its log. Nothing is polled and nothing is written.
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
      "branch. It is a thin read over the gh tool (gh api, gh run view --log-failed): for anything else about the " +
      "repository's CI, runs or logs, use gh. A refusal or a rate limit is reported as one, never as no CI; with " +
      "GitHub not configured the read refuses and says so.",
    parameters: obj({
      ref: opt(
        str({ description: "Branch, tag or commit to read the runs of; default the base branch" }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const ref = await refOf(args as { ref?: string }, deps);
      const resolved = await resolveCommit(deps, ref);
      if ("refused" in resolved)
        return {
          output: [{ type: "text" as const, text: resolved.refused }],
          details: { ref, commit: null, runs: [], opened: [] },
        };
      const listed = await deps.gh(`gh run list --commit ${resolved.sha} --limit ${RUNS_LISTED}`);
      if (listed.exitCode !== 0)
        return {
          output: [{ type: "text" as const, text: ghAnswer(listed) }],
          details: { ref, commit: resolved.sha, runs: [], opened: [] },
        };
      const runs = runsOf(listed.data);
      if (runs.length === 0) {
        return {
          output: [
            {
              type: "text" as const,
              text: `GitHub reports no workflow run for ${ref} (${shortCommit(resolved.sha)}): the repository has no workflow, or none ran for the commit it names. That is the state GitHub reported, not a refusal.`,
            },
          ],
          details: { ref, commit: resolved.sha, runs: [], opened: [] },
        };
      }
      const lines = [
        `Workflow runs for ${ref} (${shortCommit(resolved.sha)}):`,
        ...runs.map(
          (run) => `- ${run.name} ${stateWords(run.status, run.conclusion)} · ${run.url}`,
        ),
      ];
      // The failing runs are opened through the same command the gh tool runs, so the failure is rendered once.
      const opened: number[] = [];
      for (const run of runs.slice(0, FAILURES_READ)) {
        if (!isFailed(run.conclusion) || run.id === undefined) continue;
        const view = await deps.gh(`gh run view ${run.id} --log-failed`);
        opened.push(run.id);
        if (view.exitCode !== 0) lines.push(`  its failure could not be read: ${ghAnswer(view)}`);
        else lines.push(...failureDetail(view));
      }
      if (runs.length === RUNS_LISTED)
        lines.push(`…and possibly more: GitHub holds at most ${RUNS_LISTED} runs for one look.`);
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          ref,
          commit: resolved.sha,
          runs: runs.map((run) => ({
            name: run.name,
            status: run.status,
            conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
            url: run.url,
          })),
          opened,
        },
      };
    },
  }) satisfies ToolRegistration;

/** One check run as the tool reads it out of GitHub's answer. */
const checkOf = (check: unknown): CheckRun => {
  const detail = [
    text(field(field(check, "output"), "title")),
    text(field(field(check, "output"), "summary")),
  ]
    .filter((part) => part !== "")
    .join(": ");
  // The workflow run behind an Actions check, which its details URL names; another app's check has none.
  const behind = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(text(field(check, "details_url")));
  return {
    name: text(field(check, "name")),
    status: text(field(check, "status")),
    conclusion: field(check, "conclusion"),
    url: text(field(check, "html_url")),
    ...(detail === "" ? {} : { detail }),
    ...(behind === null ? {} : { runId: Number(behind[1]) }),
  };
};

/**
 * Read whether a branch's or commit's own checks are green, and — when they are not — the failing check and the test
 * its log names, through `gh api … /check-runs` and `gh run view --log-failed`.
 *
 * A ref with no check run at all is named as that: no workflow that checks it, or none for the commit it names, which
 * is not green and not a refusal.
 */
export const createBaseChecksTool = (deps: RepositoryStateDeps) =>
  ({
    name: BASE_CHECKS_TOOL_NAME,
    description:
      "Read whether a branch's or commit's own checks are green, as the bot's own GitHub account sees them: the base " +
      "branch by default, which a pull request's checks do not answer. It names each failing check and the failing " +
      "test its log names, with a bounded end of that log, and says plainly when checks are still queued or running " +
      "(not green yet, not failed). Use it for whether main is healthy, instead of guessing it from an unrelated " +
      "pull request's red check. It is a thin read over the gh tool (gh api …/check-runs, gh run view " +
      "--log-failed); for anything else about checks, use gh. A refusal or a rate limit is reported as one, never as " +
      "a green branch or as no checks.",
    parameters: obj({
      ref: opt(
        str({
          description: "Branch, tag or commit to read the checks of; default the base branch",
        }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const ref = await refOf(args as { ref?: string }, deps);
      const found = await deps.gh(
        `gh api /repos/${deps.repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`,
      );
      if (found.exitCode !== 0)
        return {
          output: [{ type: "text" as const, text: ghAnswer(found) }],
          details: { ref, green: false, checks: [] },
        };
      const checks = items(field(found.data, "check_runs")).map(checkOf);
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
          lines.push(
            `- ${check.name}: ${stateWords(check.status, check.conclusion)} · ${check.url}`,
          );
          if (opened >= FAILURES_READ) continue;
          opened++;
          if (check.runId !== undefined) {
            // The run behind the check, opened as the gh tool opens it, so a failure is rendered once.
            const view = await deps.gh(`gh run view ${check.runId} --log-failed`);
            if (view.exitCode === 0) lines.push(...failureDetail(view));
            else lines.push(`  its failure could not be read: ${ghAnswer(view)}`);
          } else if (check.detail !== undefined) {
            lines.push(`  ${check.name}'s own summary: ${check.detail}`);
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
          checks: checks.map((check) => ({
            name: check.name,
            status: check.status,
            conclusion: typeof check.conclusion === "string" ? check.conclusion : null,
            url: check.url,
          })),
        },
      };
    },
  }) satisfies ToolRegistration;

/**
 * Read whether the deployed build landed: the commit this Worker's deployment reports, placed against the base
 * branch's head (or a commit the caller names, such as a merge) by ancestry, and the workflow runs covering it.
 *
 * The comparison is {@link deployStanding}, the same function the supervisor's deploy alarm calls, so the tool and
 * the alarm cannot disagree. An unreadable tag, a refused comparison or two lines that contain neither is reported
 * as no evidence, with the command's own words; a repository with no workflow for the deployed commit is named as
 * such, so the version tag is the only evidence there is.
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
      "a work item's stored commit or a version tag's look. It compares with the same gh api … compare call the " +
      "session's own deploy alarm makes. A version tag that names no commit, a comparison GitHub refuses, or a commit " +
      "the base branch does not contain is reported as no evidence, and a repository with no workflow for the " +
      "deployed commit is named as such rather than guessed at.",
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
      const { commit } = args as { commit?: string };
      const tag = deps.deployedVersion();
      const lines: string[] = [];
      if (tag === "") {
        lines.push(
          "The deployed Worker reports no commit, because its build carries no version tag, so nothing can be placed against the base branch.",
        );
        return {
          output: [{ type: "text" as const, text: lines.join("\n") }],
          details: { deployed: "", commit: null, standing: "unknown", commits: 0 },
        };
      }
      const branch = commit === undefined || commit.trim() === "" ? await deps.baseBranch() : "";
      const where = branch === "" ? "the commit you named" : `the base branch ${branch}'s head`;
      let target = commit?.trim() ?? "";
      if (branch !== "") {
        const head = await deps.gh(
          `gh api /repos/${deps.repo}/branches/${encodeURIComponent(branch)}`,
        );
        if (head.exitCode !== 0) {
          return {
            output: [{ type: "text" as const, text: ghAnswer(head) }],
            details: { deployed: tag, commit: null, standing: "unknown", commits: 0 },
          };
        }
        target = text(field(field(head.data, "commit"), "sha"));
        if (target === "")
          lines.push(
            `GitHub answered for ${branch} without a commit, so the deployed build ${shortCommit(tag)} cannot be placed against it.`,
          );
      }
      let standing: DeployStanding = { standing: "unknown", commits: 0 };
      if (target !== "") {
        standing = await deployStanding(deps.gh, deps.repo, tag, target);
        if (standing.standing === "landed") {
          lines.push(
            `The deployed build ${shortCommit(tag)} contains ${where} (${shortCommit(target)}): the deploy landed, and the build is that commit or a newer one.`,
          );
        } else if (standing.standing === "older") {
          lines.push(
            `The deployed build ${shortCommit(tag)} is older than ${where} (${shortCommit(target)}), which is newer by ${standing.commits} ${standing.commits === 1 ? "commit" : "commits"}: the build does not contain it, so a deploy of it did not land.`,
          );
        } else {
          lines.push(
            `GitHub cannot place the deployed build ${shortCommit(tag)} against ${where} (${shortCommit(target)}) — a version tag that names no commit of this repository, a comparison GitHub refuses, or two lines that contain neither — so nothing is claimed about whether a deploy landed.`,
          );
          if (standing.refusal !== undefined) lines.push(standing.refusal);
        }
      }
      // The runs covering the deployed commit: the deploy workflow's own result, and a repository with no workflow at
      // all named as such. A refusal here is reported, never turned into "no deploy workflow".
      const covering = await deps.gh(
        `gh api /repos/${deps.repo}/actions/runs?head_sha=${encodeURIComponent(tag)}&per_page=${RUNS_LISTED}`,
      );
      if (covering.exitCode !== 0) {
        lines.push(
          `The workflow runs covering the deployed commit could not be read: ${ghAnswer(covering)}`,
        );
      } else {
        const runs = runsOf(covering.data);
        lines.push(
          runs.length === 0
            ? `No workflow run covers the deployed commit ${shortCommit(tag)}: this repository has no workflow that made it, so the version tag is the only evidence of the deploy.`
            : `Workflow runs covering the deployed commit ${shortCommit(tag)}: ${runs
                .map((run) => `${run.name} ${stateWords(run.status, run.conclusion)} · ${run.url}`)
                .join("; ")}.`,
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

/** The three reads of this repository's own state, as the main agent calls them. */
export const createRepositoryStateTools = (
  deps: RepositoryStateDeps,
): readonly ToolRegistration[] => [
  createCiRunsTool(deps),
  createDeployStateTool(deps),
  createBaseChecksTool(deps),
];
