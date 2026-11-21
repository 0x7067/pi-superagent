import { describe, expect, it } from "vitest";
import type { ApiAnswer, GitHubPort } from "../src/github/client.ts";
import {
  createGhRunner,
  createGhTool,
  ghAnswer,
  GH_TOOL_NAME,
  MAX_GH_OUTPUT_CHARS,
  type GhResult,
  sameCommit,
} from "../src/github/gh.ts";

/** GitHub's own answers, stubbed at the one place a command reads: the API call. */
class FakeApi {
  readonly paths: string[] = [];
  readonly answers = new Map<string, ApiAnswer>();
  /** Set to what the connection does instead: a read that never reaches GitHub. */
  fails: Error | undefined;

  api: GitHubPort["api"] = async (path) => {
    this.paths.push(path);
    if (this.fails !== undefined) throw this.fails;
    const answer = this.answers.get(path);
    if (answer === undefined) throw new Error(`unscripted read of ${path}`);
    return answer;
  };

  /** One read, as GitHub answers it. */
  on(path: string, body: unknown, status = 200, next?: string): void {
    this.answers.set(path, {
      status,
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(next === undefined ? {} : { next }),
    });
  }
}

const runner = (api: FakeApi, repo = "acme/widgets") => createGhRunner({ api: api.api, repo });

/** What one command printed, without the line it was asked with. */
const out = (result: GhResult): string => result.stdout;

describe("gh api", () => {
  it("reads one path and prints GitHub's own JSON", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/actions/runs?per_page=2", {
      total_count: 1,
      workflow_runs: [{ id: 7, name: "CI", status: "completed", conclusion: "success" }],
    });
    const result = await runner(api)("gh api /repos/acme/widgets/actions/runs?per_page=2");

    expect(result.exitCode).toBe(0);
    expect(out(result)).toContain('"workflow_runs"');
    expect(result.data).toMatchObject({ total_count: 1 });
    expect(api.paths).toEqual(["/repos/acme/widgets/actions/runs?per_page=2"]);
  });

  it("prints a body that is not JSON as it is, which is what a log download is", async () => {
    const api = new FakeApi();
    api.on(
      "/repos/acme/widgets/actions/jobs/12/logs",
      "2026-01-01T00:00:00Z FAIL test/one.test.ts\n",
    );
    const result = await runner(api)("gh api /repos/acme/widgets/actions/jobs/12/logs");

    expect(out(result)).toBe("2026-01-01T00:00:00Z FAIL test/one.test.ts\n");
    // Nothing that is not JSON is made up as data.
    expect(result.data).toBeUndefined();
  });

  it("follows GitHub's next pages under --paginate, up to the bound", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/x", [1, 2], 200, "/repos/acme/widgets/x?page=2");
    api.on("/repos/acme/widgets/x?page=2", [3], 200, "/repos/acme/widgets/x?page=3");
    api.on("/repos/acme/widgets/x?page=3", [4]);
    const result = await runner(api)("gh api /repos/acme/widgets/x --paginate");

    expect(result.data).toEqual([1, 2, 3, 4]);
    expect(api.paths).toHaveLength(3);
  });

  it("reports GitHub's own words and a non-zero exit, never an empty answer", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/commits/nope", { message: "Not Found" }, 404);
    const missing = await runner(api)("gh api /repos/acme/widgets/commits/nope");

    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toBe("gh: Not Found (HTTP 404)");
    expect(out(missing)).toBe("");

    api.on("/repos/acme/widgets/actions/runs", { message: "API rate limit exceeded" }, 403);
    const limited = await runner(api)("gh api /repos/acme/widgets/actions/runs");
    expect(limited.exitCode).toBe(1);
    expect(limited.stderr).toBe("gh: API rate limit exceeded (HTTP 403)");
  });

  it("reports a connection that failed as the command's words", async () => {
    const api = new FakeApi();
    api.fails = new Error("the GitHub connection failed before a response arrived");
    const result = await runner(api)("gh api /repos/acme/widgets/commits/main");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("could not reach GitHub: the GitHub connection failed");
  });

  it("cuts a long answer and says so", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/big", { blob: "x".repeat(MAX_GH_OUTPUT_CHARS * 2) });
    const result = await runner(api)("gh api /repos/acme/widgets/big");

    expect(result.stdout).toContain(`[cut: the first ${MAX_GH_OUTPUT_CHARS} of `);
    expect(result.stdout.length).toBeLessThan(MAX_GH_OUTPUT_CHARS + 200);
  });
});

describe("gh run list and gh run view", () => {
  it("lists a commit's runs, resolving the commit GitHub holds", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/commits/main", { sha: "a".repeat(40) });
    api.on("/repos/acme/widgets/actions/runs?per_page=20&head_sha=" + "a".repeat(40), {
      workflow_runs: [
        {
          id: 7,
          name: "CI",
          status: "completed",
          conclusion: "failure",
          html_url: "https://gh/runs/7",
        },
        {
          id: 8,
          name: "deploy",
          status: "queued",
          conclusion: null,
          html_url: "https://gh/runs/8",
        },
      ],
    });
    const result = await runner(api)("gh run list --commit main");

    expect(out(result)).toBe(
      [
        "- CI completed, failure · id 7 · https://gh/runs/7",
        "- deploy queued, no conclusion yet (not a failure) · id 8 · https://gh/runs/8",
      ].join("\n"),
    );
    expect(result.data).toMatchObject({ workflow_runs: expect.any(Array) });
  });

  it("reports a commit GitHub does not hold as its own refusal, not as a commit without runs", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/commits/gone", { message: "No commit found for SHA: gone" }, 422);
    const result = await runner(api)("gh run list --commit gone");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("gh: No commit found for SHA: gone (HTTP 422)");
    expect(result.stdout).toBe("");
  });

  it("shows a run's jobs, and with --log-failed the failing step, its log's end and the test it names", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/actions/runs/7", {
      name: "CI",
      status: "completed",
      conclusion: "failure",
      html_url: "https://gh/runs/7",
      head_sha: "a".repeat(40),
      event: "push",
    });
    api.on("/repos/acme/widgets/actions/runs/7/jobs?per_page=100", {
      jobs: [
        {
          id: 11,
          name: "check",
          status: "completed",
          conclusion: "success",
          steps: [{ name: "pnpm lint", status: "completed", conclusion: "success" }],
        },
        {
          id: 12,
          name: "test",
          status: "completed",
          conclusion: "failure",
          steps: [
            { name: "pnpm install", status: "completed", conclusion: "success" },
            { name: "pnpm test", status: "completed", conclusion: "failure" },
          ],
        },
      ],
    });
    api.on(
      "/repos/acme/widgets/actions/jobs/12/logs",
      [
        "2026-01-01T00:00:00Z pnpm install",
        "2026-01-01T00:01:00Z FAIL test/supervisor.test.ts > the deploy alarm > reports once",
        "2026-01-01T00:01:00Z AssertionError: expected 1 to be 2",
      ].join("\n"),
    );
    const result = await runner(api)("gh run view 7 --log-failed");

    expect(out(result)).toContain("CI completed, failure · https://gh/runs/7");
    expect(out(result)).toContain("- test: completed, failure");
    expect(out(result)).toContain('  step "pnpm test" failed');
    expect(out(result)).toContain(
      'failed job "test", step "pnpm test": test/supervisor.test.ts > the deploy alarm > reports once',
    );
    expect(out(result)).toContain("log (end):");
    expect(out(result)).toContain("AssertionError: expected 1 to be 2");
  });

  it("says a run has no failing job to read a log from", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/actions/runs/7", {
      name: "CI",
      status: "completed",
      conclusion: "success",
      html_url: "https://gh/runs/7",
      head_sha: "a".repeat(40),
      event: "push",
    });
    api.on("/repos/acme/widgets/actions/runs/7/jobs?per_page=100", {
      jobs: [{ id: 11, name: "check", status: "completed", conclusion: "success", steps: [] }],
    });
    const result = await runner(api)("gh run view 7 --log-failed");

    expect(out(result)).toContain("no failing job of this run has a log to read");
    expect(api.paths.some((path) => path.includes("/logs"))).toBe(false);
  });
});

describe("gh pr view and gh issue view", () => {
  it("shows a pull request with the checks of its head", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/pulls/12", {
      title: "A change",
      state: "open",
      draft: false,
      html_url: "https://gh/pull/12",
      additions: 4,
      deletions: 3,
      changed_files: 1,
      body: "Fixes the thing.",
      head: { ref: "superagent/7", sha: "b".repeat(40) },
      base: { ref: "main" },
    });
    api.on("/repos/acme/widgets/commits/" + "b".repeat(40) + "/check-runs?per_page=20", {
      check_runs: [{ name: "test", status: "completed", conclusion: "failure" }],
    });
    const result = await runner(api)("gh pr view 12");

    expect(out(result)).toContain("#12 A change [open] · https://gh/pull/12");
    expect(out(result)).toContain("main ← superagent/7 · +4 -3 · 1 file(s)");
    expect(out(result)).toContain("checks: test completed, failure");
    expect(out(result)).toContain("Fixes the thing.");
  });

  it("shows an issue, and says when the number is a pull request", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/issues/7", {
      title: "A bug",
      state: "open",
      html_url: "https://gh/issues/7",
      labels: [{ name: "bug" }],
      body: "It breaks.",
      pull_request: { url: "https://api.github.com/pulls/7" },
    });
    const result = await runner(api)("gh issue view 7");

    expect(out(result)).toContain("#7 A bug [open] · https://gh/issues/7");
    expect(out(result)).toContain("this number is a pull request");
    expect(out(result)).toContain("labels: bug");
  });

  it("reports a pull request GitHub does not have", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/pulls/99", { message: "Not Found" }, 404);
    const result = await runner(api)("gh pr view 99");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("gh: Not Found (HTTP 404)");
  });
});

describe("what gh refuses", () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    [
      "gh pr create --title x",
      /gh pr create is not one of the commands this path runs \(gh pr view\)/,
    ],
    ["gh release list", /gh release is not one of the read-only commands/],
    ["gh workflow run deploy", /gh workflow is not one of the read-only commands/],
    ["gh auth token", /gh auth is not one of the read-only commands/],
    ["gh api -X POST /repos/acme/widgets/issues", /only GET is read/],
    ["gh api --method DELETE /repos/acme/widgets/issues/1", /only GET is read/],
    ["gh api --field body=hi /repos/acme/widgets/issues", /--field is not one of the flags/],
    ["gh api --jq .name /repos/acme/widgets", /--jq is not one of the flags/],
    ["gh api /repos/other/thing/actions/runs", /this session serves acme\/widgets/],
    ["gh run list --repo other/thing", /--repo is not one of the flags/],
    ["gh run view 7 --log", /--log returns a whole log/],
    ["gh run view 7 --json status", /--json is not one of the flags/],
    ["gh run delete 7", /gh run delete is not one of the commands/],
    ["gh issue close 7", /gh issue close is not one of the commands/],
    ["gh issue view abc", /abc is not a number that names one of this repository's issues/],
    ["gh run list --limit 500", /--limit takes a whole number from 1 to 50/],
    ["git status", /the command line starts with "git", not gh/],
    ["gh", /no command follows gh/],
    ['gh api "/repos/acme/widgets/oops', /ends inside a quote/],
  ];

  it.each(cases)("refuses %s", async (line, message) => {
    const api = new FakeApi();
    await expect(runner(api)(line)).rejects.toThrow(message);
    // A refused command never reaches GitHub.
    expect(api.paths).toEqual([]);
  });

  it("refuses plainly when GitHub is not configured for the session", async () => {
    const run = createGhRunner({ api: undefined, repo: "acme/widgets" });
    await expect(run("gh api /repos/acme/widgets/commits/main")).rejects.toThrow(
      /GitHub is not configured for this session, so no gh command can read anything/,
    );
  });
});

describe("the gh tool", () => {
  it("answers with the command, its output and its exit code", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/commits/main", { sha: "abc1234" });
    const tool = createGhTool(runner(api));
    const result = await tool.execute({ command: "gh api /repos/acme/widgets/commits/main" });

    expect(GH_TOOL_NAME).toBe("gh");
    expect(result.output).toEqual([
      {
        type: "text",
        text: '$ gh api /repos/acme/widgets/commits/main\n{\n  "sha": "abc1234"\n}',
      },
    ]);
    expect(result.details).toEqual({
      command: "gh api /repos/acme/widgets/commits/main",
      exitCode: 0,
    });
  });

  it("shows a failure as the command's own words", async () => {
    const api = new FakeApi();
    api.on("/repos/acme/widgets/commits/nope", { message: "Not Found" }, 404);
    const result = await createGhTool(runner(api)).execute({
      command: "gh api /repos/acme/widgets/commits/nope",
    });
    expect(result.output).toEqual([
      {
        type: "text",
        text: "$ gh api /repos/acme/widgets/commits/nope\nexit 1\ngh: Not Found (HTTP 404)",
      },
    ]);
  });

  it("answers a refusal as an error the model reads", async () => {
    const tool = createGhTool(runner(new FakeApi()));
    await expect(tool.execute({ command: "gh pr merge 12" })).rejects.toThrow(
      /gh pr merge is not one of the commands this path runs \(gh pr view\)/,
    );
  });

  it("renders a result exactly once, for every caller", () => {
    expect(ghAnswer({ command: "gh api /x", exitCode: 0, stdout: '{"a":1}' })).toBe(
      '$ gh api /x\n{"a":1}',
    );
    expect(
      ghAnswer({
        command: "gh api /x",
        exitCode: 1,
        stdout: "",
        stderr: "gh: Not Found (HTTP 404)",
      }),
    ).toBe("$ gh api /x\nexit 1\ngh: Not Found (HTTP 404)");
  });
});

describe("commit names", () => {
  it("compares commit names as one commit, abbreviated or not", () => {
    expect(sameCommit("abc1234def", "abc1234")).toBe(true);
    expect(sameCommit("abc1234", "def5678")).toBe(false);
    expect(sameCommit("", "abc1234")).toBe(false);
  });
});
