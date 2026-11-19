import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { ApiAnswer, GitHubPort } from "./client.ts";

export const GH_TOOL_NAME = "gh";

/** The most of one command's output a look keeps: enough for a run's jobs, a list or a JSON body, and cut past it. */
export const MAX_GH_OUTPUT_CHARS = 12_000;

/** How many pages `gh api --paginate` follows before it stops: one look reads a bounded amount and says so. */
export const MAX_GH_PAGES = 5;

/** How much of a body one line of a view keeps, so one long description cannot crowd out the rest of the answer. */
const MAX_BODY_CHARS = 1_200;

/** How many lines of a failed job's log one view keeps, from its end, where the failure is written. */
const MAX_LOG_LINES = 25;

/**
 * What one gh command did: the line as it was given, the exit code it would have, and its two streams. `data` is the
 * JSON a command read, when GitHub answered with some, so code can use the answer the text already shows.
 */
export type GhResult = {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  /** GitHub's own words when the command failed; absent when it did not write any. */
  readonly stderr?: string;
  readonly data?: unknown;
};

/**
 * Runs one read-only gh command line and answers with gh's own words: its exit code, its output cut to
 * {@link MAX_GH_OUTPUT_CHARS} with the cut visible, and GitHub's message on a failure. A command that would write,
 * authenticate as another account, read another repository or fall outside the allowlist is refused with an error
 * instead of run.
 */
export type GhRunner = (line: string) => Promise<GhResult>;

/** The commands this runner runs, in the shape a refusal and the tool's description name them. */
export const GH_COMMANDS: readonly string[] = [
  "gh api <path> [--paginate]",
  "gh run list (--branch <branch> | --commit <sha>) [--limit <n>]",
  "gh run view <run-id> [--log-failed]",
  "gh pr view <number>",
  "gh issue view <number>",
];

/** The conclusions that mean a run, a job, a step or a check failed; every other value ended or is still going. */
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

/** Whether something GitHub reports a conclusion for failed. */
export const isFailed = (conclusion: unknown): boolean =>
  typeof conclusion === "string" && FAILED.has(conclusion);

/** Whether it ended at all: a status without a conclusion is still queued, running or waiting — not a failure. */
export const hasEnded = (conclusion: unknown): boolean =>
  typeof conclusion === "string" && conclusion !== "";

/** How a run, a job or a check stands in words, so a queued one never reads as a failure. */
export const stateWords = (status: unknown, conclusion: unknown): string =>
  hasEnded(conclusion)
    ? `${text(status)}, ${text(conclusion)}`
    : `${text(status)}, no conclusion yet (not a failure)`;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A JSON body as data, or `undefined` when the body is not JSON (a log download, an empty 204). */
function json(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** One field of a JSON value, as an object or `undefined`. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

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

/** The end of a job's log, bounded: where a failure is written. */
export function logExcerpt(log: string): string {
  return log
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .slice(-MAX_LOG_LINES)
    .join("\n");
}

/** A body as one line of a view, cut when it is long. */
const oneLine = (body: unknown): string => {
  const value = text(body).replace(/\s+/gu, " ").trim();
  return value.length > MAX_BODY_CHARS ? `${value.slice(0, MAX_BODY_CHARS)}…[cut]` : value;
};

/**
 * Cuts the output to the bound and says so. `keepTail` keeps the end instead of the start, which is where a log
 * says what failed.
 */
function bound(output: string, keepTail = false): string {
  if (output.length <= MAX_GH_OUTPUT_CHARS) return output;
  const head = keepTail
    ? `…[cut: the last ${MAX_GH_OUTPUT_CHARS} of ${output.length} characters]\n`
    : "";
  const tail = keepTail
    ? ""
    : `\n…[cut: the first ${MAX_GH_OUTPUT_CHARS} of ${output.length} characters]`;
  const kept = keepTail ? output.slice(-MAX_GH_OUTPUT_CHARS) : output.slice(0, MAX_GH_OUTPUT_CHARS);
  return `${head}${kept}${tail}`;
}

/**
 * Splits a command line into words, honouring single and double quotes. Nothing is a shell here: no variable is
 * expanded, no pipe is read and no redirect is written, so a command line is exactly the words it holds.
 */
export function ghWords(line: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (const character of line.trim()) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/u.test(character)) {
      if (current !== "") words.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (quote !== undefined) throw new Error("gh refused: the command line ends inside a quote");
  if (current !== "") words.push(current);
  return words;
}

/** A refusal in plain words: the command is not run, and what is run instead is named. */
function refuse(why: string): never {
  throw new Error(
    `gh refused this command: ${why}. Nothing ran and nothing was written; this path runs only ${GH_COMMANDS.join(", ")}.`,
  );
}

/** The next word, which a flag needs; a flag at the end has none. */
function valueOf(words: readonly string[], index: number, flag: string): string {
  const value = words[index + 1];
  return value === undefined ? refuse(`${flag} needs a value`) : value;
}

/** A count of the kind GitHub's numbers are: what a run, a pull request or an issue is named by. */
function numberArg(raw: string, what: string): number {
  const parsed = Number(raw);
  return !Number.isSafeInteger(parsed) || parsed <= 0
    ? refuse(`${raw} is not a number that names one of this repository's ${what}`)
    : parsed;
}

/** What one command line asks for, once it is known to be allowed. */
type Intent =
  | { readonly kind: "api"; readonly path: string; readonly paginate: boolean }
  | {
      readonly kind: "run-list";
      readonly filter: string;
      readonly limit: number;
      readonly resolve?: string;
    }
  | { readonly kind: "run-view"; readonly id: number; readonly logFailed: boolean }
  | { readonly kind: "pr-view"; readonly number: number }
  | { readonly kind: "issue-view"; readonly number: number };

/** Reads one command line into what it asks for, refusing anything outside the read-only list. */
function plan(words: readonly string[], repo: string): Intent {
  const [, command, ...rest] = words;
  if (command === undefined) refuse("no command follows gh");
  if (command === "api") {
    let paginate = false;
    let path: string | undefined;
    for (let index = 0; index < rest.length; index++) {
      const word = rest[index]!;
      if (word === "--paginate") {
        paginate = true;
        continue;
      }
      if (word === "-X" || word === "--method") {
        const method = valueOf(rest, index, word).toUpperCase();
        if (method !== "GET") refuse(`${word} ${method} would change something; only GET is read`);
        index++;
        continue;
      }
      if (word.startsWith("-"))
        refuse(`${word} is not one of the flags gh api may use here (--paginate, -X GET)`);
      if (path !== undefined) refuse("gh api takes one path");
      path = word;
    }
    if (path === undefined || path === "")
      return refuse("gh api needs a path, such as /repos/owner/name/actions/runs");
    const full = path.startsWith("/") ? path : `/${path}`;
    // The session serves one repository, and a path that names another one is refused rather than read with a token
    // that may reach it.
    const named = /^\/repos(?:itories)?\/([^/?]+)\/([^/?]+)/u.exec(full);
    if (named !== null) {
      const other = `${named[1]}/${named[2]}`;
      if (other.toLowerCase() !== repo.toLowerCase())
        refuse(
          `the path names ${other}, and this session serves ${repo === "" ? "no repository" : repo}`,
        );
    }
    return { kind: "api", path: full, paginate };
  }
  if (command === "run") {
    const sub = rest[0];
    if (sub === "list") {
      let filter = "";
      let limit = 20;
      let resolve: string | undefined;
      for (let index = 1; index < rest.length; index++) {
        const word = rest[index]!;
        if (word === "--branch" || word === "--commit") {
          const value = valueOf(rest, index, word);
          index++;
          // A commit is resolved to its full name, which is what the API filters runs by; GitHub holds no filter for
          // an abbreviation, and a value that names nothing is refused rather than read as no runs.
          if (word === "--commit") resolve = value;
          else filter = `&branch=${encodeURIComponent(value)}`;
          continue;
        }
        if (word === "--limit") {
          const value = valueOf(rest, index, word);
          index++;
          const parsed = Number(value);
          if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50)
            refuse("--limit takes a whole number from 1 to 50");
          limit = parsed;
          continue;
        }
        refuse(
          `${word} is not one of the flags gh run list may use here (--branch, --commit, --limit)`,
        );
      }
      return { kind: "run-list", filter, limit, ...(resolve === undefined ? {} : { resolve }) };
    }
    if (sub === "view") {
      let logFailed = false;
      let id: number | undefined;
      for (let index = 1; index < rest.length; index++) {
        const word = rest[index]!;
        if (word === "--log-failed") {
          logFailed = true;
          continue;
        }
        if (word === "--log")
          refuse(
            "--log returns a whole log, which is more than one look keeps; --log-failed reads the failing step's end",
          );
        if (word.startsWith("-"))
          refuse(`${word} is not one of the flags gh run view may use here (--log-failed)`);
        if (id !== undefined) refuse("gh run view takes one run");
        id = numberArg(word, "runs");
      }
      if (id === undefined) return refuse("gh run view needs a run id, as gh run list reports it");
      return { kind: "run-view", id, logFailed };
    }
    refuse(
      `gh run ${sub ?? ""} is not one of the commands this path runs (gh run list, gh run view)`,
    );
  }
  if (command === "pr" || command === "issue") {
    if (rest[0] !== "view")
      return refuse(
        `gh ${command} ${rest[0] ?? ""} is not one of the commands this path runs (gh ${command} view)`,
      );
    const raw = rest[1];
    if (raw === undefined) return refuse(`gh ${command} view needs a number`);
    if (rest.length > 2) return refuse(`${rest[2]} is not a flag gh ${command} view may use here`);
    const number = numberArg(raw, command === "pr" ? "pull requests" : "issues");
    return command === "pr" ? { kind: "pr-view", number } : { kind: "issue-view", number };
  }
  return refuse(`gh ${command} is not one of the read-only commands this path runs`);
}

/** What runs one command: the bot's own GitHub access, and the repository this session serves. */
export type GhDeps = {
  /** The bot's own GitHub access; `undefined` where this session is not configured for a repository. */
  readonly api: GitHubPort["api"] | undefined;
  /** `owner/name` of the repository this session serves. */
  readonly repo: string;
};

/** Whether two commit names are the same commit: equal, or one the other's abbreviation. */
export const sameCommit = (left: string, right: string): boolean => {
  const one = left.trim().toLowerCase();
  const other = right.trim().toLowerCase();
  if (one === "" || other === "") return false;
  if (one === other) return true;
  return one.length >= 7 && other.length >= 7 && (one.startsWith(other) || other.startsWith(one));
};

/** The short name of a commit, as a report names it. */
export const shortCommit = (sha: string): string => sha.slice(0, 7);

/** One command's answer as gh would have printed it: the line, the output, and a failure's own words. */
export function ghAnswer(result: GhResult): string {
  const lines = [`$ ${result.command}`];
  if (result.stdout.trim() !== "") lines.push(result.stdout.trimEnd());
  const said = result.stderr ?? "";
  if (result.exitCode !== 0) {
    lines.push(`exit ${result.exitCode}`);
    if (said.trim() !== "") lines.push(said.trimEnd());
  }
  return lines.join("\n");
}

export function createGhRunner(deps: GhDeps): GhRunner {
  const commit = `/repos/${deps.repo}`;

  /** One read of the API, or the failure of the connection itself kept as words rather than thrown away. */
  const read = async (path: string): Promise<ApiAnswer> => {
    if (deps.api === undefined)
      throw new Error(
        "GitHub is not configured for this session, so no gh command can read anything. That says nothing about whether the repository has CI, checks or a deploy.",
      );
    try {
      return await deps.api(path);
    } catch (error) {
      return {
        status: 0,
        body: `could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  /** GitHub's own message for a status that is not ok, as gh prints it. */
  const failure = (answer: ApiAnswer): GhResult | undefined => {
    if (answer.status >= 200 && answer.status < 300) return undefined;
    const message = text(field(json(answer.body), "message"));
    const said =
      answer.status === 0
        ? answer.body
        : `${message === "" ? "the read failed" : message} (HTTP ${answer.status})`;
    return { command: "", exitCode: 1, stdout: "", stderr: `gh: ${said}` };
  };

  /** A JSON answer: its data, and the body as gh prints it. */
  const asJson = (answer: ApiAnswer): { readonly data: unknown; readonly stdout: string } => {
    const data = json(answer.body);
    return { data, stdout: data === undefined ? answer.body : JSON.stringify(data, null, 2) };
  };

  /** The runs of a commit, as the run list shows them. */
  const runLines = (data: unknown): string =>
    list(field(data, "workflow_runs"))
      .map((run) => {
        const id = num(field(run, "id"));
        return `- ${text(field(run, "name"))} ${stateWords(field(run, "status"), field(run, "conclusion"))} · id ${id ?? "?"} · ${text(field(run, "html_url"))}`;
      })
      .join("\n");

  /** One run with its jobs, and with --log-failed the end of the log of the step that failed. */
  const runView = async (intent: Intent & { kind: "run-view" }): Promise<GhResult> => {
    const found = await read(`${commit}/actions/runs/${intent.id}`);
    const failed = failure(found);
    if (failed !== undefined) return failed;
    const { data, stdout } = asJson(found);
    const lines = [
      `${text(field(data, "name"))} ${stateWords(field(data, "status"), field(data, "conclusion"))} · ${text(field(data, "html_url"))}`,
      `commit ${text(field(data, "head_sha"))}, event ${text(field(data, "event"))}`,
    ];
    const jobs = await read(`${commit}/actions/runs/${intent.id}/jobs?per_page=100`);
    const jobsFailure = failure(jobs);
    const jobLines: string[] = [];
    let failing: { readonly id: number; readonly name: string; readonly step: string } | undefined;
    if (jobsFailure === undefined) {
      for (const job of list(field(json(jobs.body), "jobs"))) {
        const id = num(field(job, "id"));
        const name = text(field(job, "name"));
        jobLines.push(`- ${name}: ${stateWords(field(job, "status"), field(job, "conclusion"))}`);
        const steps = list(field(job, "steps"));
        const bad = steps.find((step) => isFailed(field(step, "conclusion")));
        if (bad !== undefined)
          jobLines.push(`  step ${JSON.stringify(text(field(bad, "name")))} failed`);
        if (failing === undefined && id !== undefined && isFailed(field(job, "conclusion")))
          failing = { id, name, step: text(field(bad ?? steps.at(-1), "name")) };
      }
      lines.push(jobLines.length === 0 ? "no job of this run was read" : jobLines.join("\n"));
    } else {
      lines.push(`its jobs could not be read: ${jobsFailure.stderr}`);
    }
    if (!intent.logFailed)
      return { command: "", exitCode: 0, stdout: bound(lines.join("\n")), data };
    if (failing === undefined) {
      lines.push("no failing job of this run has a log to read");
      return { command: "", exitCode: 0, stdout: lines.join("\n"), data };
    }
    const log = await read(`${commit}/actions/jobs/${failing.id}/logs`);
    const logFailure = failure(log);
    if (logFailure !== undefined) {
      lines.push(
        `the log of the failing job ${JSON.stringify(failing.name)} could not be read: ${logFailure.stderr}`,
      );
      return { command: "", exitCode: 0, stdout: lines.join("\n"), data };
    }
    const test = failingTestOf(log.body);
    lines.push(
      `failed job ${JSON.stringify(failing.name)}${failing.step === "" ? "" : `, step ${JSON.stringify(failing.step)}`}${test === undefined ? "" : `: ${test}`}`,
      "log (end):",
      bound(logExcerpt(log.body), true),
    );
    return { command: "", exitCode: 0, stdout: lines.join("\n"), data };
  };

  /** One pull request as gh pr view shows it, with the checks of its head when it is open. */
  const prView = async (intent: Intent & { kind: "pr-view" }): Promise<GhResult> => {
    const found = await read(`${commit}/pulls/${intent.number}`);
    const failed = failure(found);
    if (failed !== undefined) return failed;
    const { data } = asJson(found);
    const state =
      field(data, "merged") === true
        ? "merged"
        : text(field(data, "state")) === "closed"
          ? "closed"
          : field(data, "draft") === true
            ? "draft"
            : "open";
    const lines = [
      `#${intent.number} ${text(field(data, "title"))} [${state}] · ${text(field(data, "html_url"))}`,
      `${text(field(field(data, "base"), "ref"))} ← ${text(field(field(data, "head"), "ref"))} · +${num(field(data, "additions")) ?? 0} -${num(field(data, "deletions")) ?? 0} · ${num(field(data, "changed_files")) ?? 0} file(s)`,
    ];
    if (oneLine(field(data, "body")) !== "") lines.push(oneLine(field(data, "body")));
    const sha = text(field(field(data, "head"), "sha"));
    if (sha !== "" && state === "open") {
      const checks = await read(`${commit}/commits/${sha}/check-runs?per_page=20`);
      const checksFailure = failure(checks);
      if (checksFailure !== undefined)
        lines.push(`its checks could not be read: ${checksFailure.stderr}`);
      else {
        const runs = list(field(json(checks.body), "check_runs"));
        lines.push(
          runs.length === 0
            ? "no check ran for its head"
            : `checks: ${runs
                .map(
                  (check) =>
                    `${text(field(check, "name"))} ${stateWords(field(check, "status"), field(check, "conclusion"))}`,
                )
                .join("; ")}`,
        );
      }
    }
    return { command: "", exitCode: 0, stdout: lines.join("\n"), data };
  };

  /** One issue as gh issue view shows it. */
  const issueView = async (intent: Intent & { kind: "issue-view" }): Promise<GhResult> => {
    const found = await read(`${commit}/issues/${intent.number}`);
    const failed = failure(found);
    if (failed !== undefined) return failed;
    const { data } = asJson(found);
    const labels = list(field(data, "labels"))
      .map((label) => text(field(label, "name")))
      .filter((name) => name !== "");
    const lines = [
      `#${intent.number} ${text(field(data, "title"))} [${text(field(data, "state"))}] · ${text(field(data, "html_url"))}`,
    ];
    if (field(data, "pull_request") !== undefined)
      lines.push("this number is a pull request; gh pr view reads it as one");
    if (labels.length > 0) lines.push(`labels: ${labels.join(", ")}`);
    if (oneLine(field(data, "body")) !== "") lines.push(oneLine(field(data, "body")));
    return { command: "", exitCode: 0, stdout: lines.join("\n"), data };
  };

  return async (line: string): Promise<GhResult> => {
    const words = ghWords(line);
    if (words[0] !== "gh")
      refuse(
        `the command line starts with ${words[0] === undefined ? "nothing" : JSON.stringify(words[0])}, not gh`,
      );
    const intent = plan(words, deps.repo);
    if (intent.kind === "api") {
      const answer = await read(intent.path);
      const failed = failure(answer);
      if (failed !== undefined) return { ...failed, command: line };
      const { data } = asJson(answer);
      // --paginate follows GitHub's own next links, up to a bound, and merges the pages of a list: one look reads a
      // bounded amount rather than an unbounded list.
      let merged: unknown[] | undefined = Array.isArray(data) ? [...data] : undefined;
      let next = answer.next;
      let pages = 1;
      while (
        intent.paginate &&
        merged !== undefined &&
        next !== undefined &&
        pages < MAX_GH_PAGES
      ) {
        const more = await read(next);
        if (failure(more) !== undefined) break;
        const page = json(more.body);
        if (!Array.isArray(page)) break;
        merged.push(...page);
        next = more.next;
        pages++;
      }
      const body = merged === undefined ? data : merged;
      return {
        command: line,
        exitCode: 0,
        stdout: bound(body === undefined ? answer.body : JSON.stringify(body, null, 2)),
        ...(body === undefined ? {} : { data: body }),
      };
    }
    if (intent.kind === "run-list") {
      let query = intent.filter;
      if (intent.resolve !== undefined) {
        const found = await read(`${commit}/commits/${encodeURIComponent(intent.resolve)}`);
        const failed = failure(found);
        // A commit GitHub does not hold is reported as its own refusal, never as a commit without runs.
        if (failed !== undefined) return { ...failed, command: line };
        query = `&head_sha=${encodeURIComponent(text(field(json(found.body), "sha")))}`;
      }
      const answer = await read(`${commit}/actions/runs?per_page=${intent.limit}${query}`);
      const failed = failure(answer);
      if (failed !== undefined) return { ...failed, command: line };
      const { data } = asJson(answer);
      return {
        command: line,
        exitCode: 0,
        stdout: bound(runLines(data)),
        ...(data === undefined ? {} : { data }),
      };
    }
    if (intent.kind === "run-view") return { ...(await runView(intent)), command: line };
    if (intent.kind === "pr-view") return { ...(await prView(intent)), command: line };
    return { ...(await issueView(intent)), command: line };
  };
}

/**
 * Run one read-only gh command for the repository this session serves, and read what it answered.
 *
 * The bot's token is already in place, so a link, a run or a log is read as the account the agent works as. A refusal
 * is an error the model reads: nothing ran.
 */
export const createGhTool = (run: GhRunner) =>
  ({
    name: GH_TOOL_NAME,
    description:
      "Run one read-only gh command against the repository this session serves, with the bot's own GitHub account " +
      "already signed in, and read its answer bounded. It runs only: " +
      GH_COMMANDS.join("; ") +
      ". gh api reads any GET of GitHub's API, which is every question below and the next ones too; gh run list " +
      "and gh run view report a commit's or branch's workflow runs, and with --log-failed the end of the failing " +
      "job's log and the test it names; gh pr view and gh issue view report one pull request or issue. Use it for " +
      "anything about the repository's CI, deploys, pull requests or issues that has no wrapper here (ci_runs, " +
      "base_checks and deploy_state answer the common ones). A command that would write, authenticate as another " +
      "account, read another repository or fall outside that list is refused in plain words and nothing is run: a " +
      "refusal is not an empty answer. A command that fails answers with GitHub's own words and its exit code, " +
      'never as "there is nothing". Output is cut to ' +
      MAX_GH_OUTPUT_CHARS +
      " characters with the cut visible; nothing is polled, nothing is written and nothing is cached.",
    parameters: obj({
      command: str({
        minLength: 4,
        maxLength: 1_000,
        description:
          "One gh command line, such as 'gh run list --commit 1a2b3c4' or 'gh api /repos/owner/name/commits/main/check-runs'",
      }),
    }),
    replay: "safe",
    execute: async (args) => {
      const { command } = args as { command: string };
      const result = await run(command);
      return {
        output: [{ type: "text" as const, text: ghAnswer(result) }],
        details: { command: result.command, exitCode: result.exitCode },
      };
    },
  }) satisfies ToolRegistration;
