import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import configText from "../.pi/superagent.yml?raw";
import readmeText from "../README.md?raw";
import { ConfigError, parseConfig } from "../src/github/config.ts";
import { decide, mentions, stripMention, type Trigger } from "../src/github/decide.ts";
import { GitHubError, githubClient } from "../src/github/client.ts";
import { parseEvent, verifySignature } from "../src/github/webhook.ts";
import { temporaryFailure } from "../src/sandbox/transport-failure.ts";

const config = parseConfig(`
repo: acme/widgets
mention: "@widget-bot"
allow: [Alice, bob]
maxConcurrent: 2
rules:
  - label: agent-ok
    action: work
  - label: no-agent
    action: ignore
`);

const trigger = (overrides: Partial<Trigger> = {}): Trigger => ({
  issue: 7,
  commentId: 100,
  author: "alice",
  body: "@widget-bot please fix the typo",
  title: "Typo in README",
  labels: [],
  ...overrides,
});

describe("superagent.yml", () => {
  it("normalizes the allow list and fills defaults", () => {
    expect(config).toEqual({
      repo: "acme/widgets",
      mention: "@widget-bot",
      allow: ["alice", "bob"],
      allowWriters: false,
      baseBranch: "main",
      maxConcurrent: 2,
      rules: [
        { label: "agent-ok", action: "work" },
        { label: "no-agent", action: "ignore" },
      ],
      record: false,
      sandbox: "nimbus",
      triage: "off",
      merge: "person",
    });
    const withRule = (rule: string) =>
      parseConfig(`repo: a/b\nmention: "@bot"\nallow: [a]\n${rule}\n`);
    expect(withRule("triage: off").triage).toBe("off");
    expect(withRule("triage: ask").triage).toBe("ask");
    expect(withRule("triage: start").triage).toBe("start");
    expect(() => withRule("triage: always")).toThrow("`triage` must be off, ask or start");
    expect(withRule("record: true").record).toBe(true);
    expect(withRule("record: false").record).toBe(false);
    expect(withRule("merge: auto").merge).toBe("auto");
    expect(() => withRule("merge: always")).toThrow("`merge` must be person or auto");
  });

  it("keeps the defaults when neither record nor triage is in the file", () => {
    const absent = parseConfig('repo: a/b\nmention: "@bot"\nallow: [a]\n');
    expect(absent.record).toBe(false);
    expect(absent.triage).toBe("off");
  });

  it("refuses the replaced spellings and names the word to use instead", () => {
    const withRule = (rule: string) =>
      parseConfig('repo: a/b\nmention: "@bot"\nallow: [a]\n' + rule + "\n");
    expect(() => withRule("triage: propose")).toThrow(
      /triage: propose.*no longer read; say.*triage: ask/,
    );
    expect(() => withRule("triage: true")).toThrow(
      /triage: true.*no longer read; say.*triage: ask/,
    );
    expect(() => withRule("triage: false")).toThrow(
      /triage: false.*no longer read; say.*triage: off/,
    );
    expect(() => withRule("dryRun: true")).toThrow(/dryRun.*no longer read; say.*record/);
    expect(() => withRule("dryRun: false")).toThrow(/dryRun.*no longer read; say.*record/);
  });

  it("describes the three plain settings the same way in its own file and the README", () => {
    for (const line of [
      "# Who may ask for work: the GitHub logins listed, and anyone with write access when `allowWriters` is true.",
      "# What the mute does: when true, record what the agent would do and act on nothing.",
      "# What a new issue does: ask offers it to a person first, start starts it, and off ignores it.",
    ]) {
      expect(configText).toContain(line);
      expect(readmeText).toContain(line);
    }
    expect(configText).toMatch(/^record: (?:true|false)$/m);
    expect(configText).toMatch(/^triage: (?:off|ask|start)$/m);
    expect(readmeText).toContain("record: true");
    expect(readmeText).toContain("triage: off");
    expect(configText).not.toContain("dryRun");
    expect(configText).not.toContain("propose");
    expect(readmeText).not.toContain("dryRun");
  });

  it("lets a repository choose the Linux sandbox and refuses an unknown one", () => {
    const base = 'repo: a/b\nmention: "@bot"\nallow: [a]\n';
    expect(parseConfig(`${base}sandbox: linux\n`).sandbox).toBe("linux");
    expect(parseConfig(`${base}sandbox: nimbus\n`).sandbox).toBe("nimbus");
    expect(() => parseConfig(`${base}sandbox: docker\n`)).toThrow(
      "`sandbox` must be nimbus or linux",
    );
  });

  it("lets write access stand in for an empty allow list only when allowWriters is on", () => {
    const open = parseConfig('repo: a/b\nmention: "@bot"\nallowWriters: true\n');
    expect(open.allow).toEqual([]);
    expect(open.allowWriters).toBe(true);
    expect(parseConfig('repo: a/b\nmention: "@bot"\nallow: [a]\n').allowWriters).toBe(false);
    expect(() => parseConfig('repo: a/b\nmention: "@bot"\nallowWriters: false\n')).toThrow(
      "or set `allowWriters: true`",
    );
  });

  it("keeps logins that YAML would read as numbers, booleans or null", () => {
    const parsed = parseConfig(
      'repo: 0x7067/playground\nmention: "@0x7067-bot"\nallow: [0x7067, 123, true, NULL]\nrecord: true\nmaxConcurrent: 3\n',
    );
    expect(parsed.allow).toEqual(["0x7067", "123", "true", "null"]);
    expect(parsed.record).toBe(true);
    expect(parsed.maxConcurrent).toBe(3);
    expect(decide(trigger({ author: "0x7067", body: "@0x7067-bot go" }), parsed)).toEqual({
      act: true,
      reason: "mentioned by allowed user",
      allowedBy: "allow",
    });
  });

  it.each([
    ["mention: '@bot'\nallow: [a]", "`repo` must be owner/name"],
    ["repo: a/b\nmention: bot\nallow: [a]", "`mention` must be a GitHub login starting with @"],
    [
      "repo: a/b\nmention: '@bot'",
      "`allow` must list at least one GitHub login, or set `allowWriters: true`",
    ],
    [
      "repo: a/b\nmention: '@bot'\nallow: [a]\nrules: [{label: x, action: nuke}]",
      "each rule needs id + instruction, or label + action",
    ],
    ["repo: [unclosed", "superagent.yml:"],
  ])("rejects an invalid file: %s", (text, message) => {
    expect(() => parseConfig(text)).toThrow(ConfigError);
    expect(() => parseConfig(text)).toThrow(message);
  });
});

describe("who may dispatch work", () => {
  it.each([
    [trigger(), { act: true, reason: "mentioned by allowed user", allowedBy: "allow" }],
    [
      trigger({ author: "Alice" }),
      { act: true, reason: "mentioned by allowed user", allowedBy: "allow" },
    ],
    [
      trigger({ author: "mallory" }),
      { act: false, why: "not allowed", reason: "author mallory not in allow list" },
    ],
    [trigger({ author: "widget-bot" }), { act: false, why: "own comment", reason: "own comment" }],
    [
      trigger({ body: "looks good to me" }),
      { act: false, why: "no mention", reason: "no mention" },
    ],
    [
      trigger({ body: "looks good", labels: ["agent-ok"] }),
      { act: true, reason: "rule: label agent-ok", allowedBy: "allow", label: "agent-ok" },
    ],
    [
      trigger({ author: "mallory", body: "do it", labels: ["agent-ok"] }),
      { act: false, why: "not allowed", reason: "author mallory not in allow list" },
    ],
    [
      trigger({ labels: ["no-agent", "agent-ok"] }),
      { act: false, why: "ignored by rule", reason: "ignored by rule" },
    ],
  ])("decides %#", (input, decision) => {
    expect(decide(input, config)).toEqual(decision);
  });

  it("records who let an accepted request in, and no grant for a rejected one", () => {
    const writers = parseConfig(
      'repo: acme/widgets\nmention: "@widget-bot"\nallow: [alice]\nallowWriters: true\n',
    );
    expect(decide(trigger({ author: "mallory", writer: true }), writers)).toEqual({
      act: true,
      reason: "mentioned by allowed user",
      allowedBy: "writer",
    });
    const labelled = decide(trigger({ body: "looks good", labels: ["agent-ok"] }), config);
    expect(labelled).toMatchObject({ act: true, allowedBy: "allow", label: "agent-ok" });
    const mentioned = decide(trigger({ labels: ["agent-ok"] }), config);
    expect(mentioned).toEqual({
      act: true,
      reason: "mentioned by allowed user",
      allowedBy: "allow",
    });
    expect(decide(trigger({ author: "mallory" }), config)).not.toHaveProperty("allowedBy");
  });

  it("matches the mention as a whole login and strips it from the request", () => {
    expect(mentions("hey @widget-bot, fix it", "@widget-bot")).toBe(true);
    expect(mentions("@Widget-Bot fix it", "@widget-bot")).toBe(true);
    expect(mentions("ping @widget-bot-2", "@widget-bot")).toBe(false);
    expect(mentions("mail me at x@widget-bot", "@widget-bot")).toBe(false);
    expect(stripMention("@widget-bot  fix the typo ", "@widget-bot")).toBe("fix the typo");
  });
});

describe("write access may dispatch work", () => {
  const withWriters = parseConfig(
    'repo: acme/widgets\nmention: "@widget-bot"\nallow: [alice]\nallowWriters: true\n',
  );
  it.each([
    [
      trigger({ author: "mallory", writer: true }),
      withWriters,
      { act: true, reason: "mentioned by allowed user", allowedBy: "writer" },
    ],
    [
      trigger({ author: "mallory", writer: false }),
      withWriters,
      { act: false, why: "not allowed", reason: "author mallory not in allow list" },
    ],
    [
      trigger({ author: "mallory", writer: true }),
      config,
      { act: false, why: "not allowed", reason: "author mallory not in allow list" },
    ],
  ])("decides %#", (input, settings, decision) => {
    expect(decide(input, settings)).toEqual(decision);
  });
});

describe("write access to the repository", () => {
  const permissionOf = (status: number, permission = "") =>
    githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async () => new Response(JSON.stringify({ permission }), { status }),
    });

  it.each([
    ["write", true],
    ["admin", true],
    ["read", false],
  ])("reads permission %s as write access %s", async (permission, expected) => {
    expect(await permissionOf(200, permission).canWrite("mallory")).toBe(expected);
  });

  it("treats a login that is not a collaborator as no write access", async () => {
    expect(await permissionOf(404).canWrite("mallory")).toBe(false);
  });

  it("throws on other failures", async () => {
    await expect(permissionOf(500).canWrite("mallory")).rejects.toThrow(GitHubError);
  });

  it("asks for the permission of the URL-encoded login", async () => {
    const urls: string[] = [];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (url) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ permission: "write" }));
      },
    });
    await client.canWrite("a b");
    expect(urls).toEqual([
      "https://api.github.com/repos/acme/widgets/collaborators/a%20b/permission",
    ]);
  });
});

describe("GitHub transport failures", () => {
  it.each([
    { status: 429, headers: { "Retry-After": "60" }, delay: 60_000 },
    { status: 403, headers: { "Retry-After": "30" }, delay: 30_000 },
    { status: 403, headers: undefined, delay: undefined },
  ])("preserves the retry deadline, not just HTTP $status", async ({ status, headers, delay }) => {
    const github = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async () => new Response("limited", { status, headers }),
    });
    const failure: unknown = await github
      .branchHead("feature/one")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GitHubError);
    expect(temporaryFailure(failure)?.retryAfterMs).toBe(delay);
    expect(temporaryFailure(failure) !== undefined).toBe(delay !== undefined);
  });
});

it("reads every page of a head's check runs, so a failure past the first hundred still counts", async () => {
  const pages: string[] = [];
  const client = githubClient({
    repo: "acme/widgets",
    token: "token",
    fetch: async (url) => {
      const text = String(url);
      if (!text.includes("/check-runs")) {
        return Response.json({
          title: "A pull request",
          body: "",
          state: "open",
          draft: false,
          additions: 1,
          deletions: 1,
          changed_files: 1,
          head: { ref: "superagent/7", sha: "abc123" },
        });
      }
      pages.push(text);
      const page = new URL(text).searchParams.get("page");
      // GitHub answers the first page whether or not the request names it, and the failing run is on the second.
      return Response.json({
        total_count: 101,
        check_runs:
          page === null || page === "1"
            ? Array.from({ length: 100 }, (_, index) => ({
                name: `shard-${index}`,
                status: "completed",
                conclusion: "success",
              }))
            : [{ name: "shard-100", status: "completed", conclusion: "failure" }],
      });
    },
  });
  const pull = await client.pullRequest(12);
  expect(pull?.checks).toHaveLength(101);
  expect(pull?.checks.at(-1)).toMatchObject({ name: "shard-100", result: "failure" });
  expect(pages).toHaveLength(2);
});

it("keeps GitHub's answer when a merge request is rate limited, so the phase retries it", async () => {
  const client = githubClient({
    repo: "acme/widgets",
    token: "token",
    fetch: async () =>
      new Response("You have exceeded a secondary rate limit", {
        status: 429,
        headers: { "Retry-After": "30" },
      }),
  });
  const failure: unknown = await client
    .mergePullRequest(12, "abc123")
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(GitHubError);
  expect(temporaryFailure(failure)?.retryAfterMs).toBe(30_000);
  expect((failure as Error).message).toContain("secondary rate limit");
});

it("reads the review state and the changed paths a merge decision needs", async () => {
  const client = githubClient({
    repo: "acme/widgets",
    token: "token",
    fetch: async (url) => {
      const text = String(url);
      if (text.endsWith("/pulls/12"))
        return Response.json({
          requested_reviewers: [{ login: "ada" }],
          requested_teams: [],
        });
      if (text.includes("/reviews"))
        return Response.json([
          { user: { login: "ada" }, state: "CHANGES_REQUESTED" },
          { user: { login: "kim" }, state: "CHANGES_REQUESTED" },
          { user: { login: "kim" }, state: "COMMENTED" },
          // A decision can replace a prior decision from the same reviewer.
          { user: { login: "ada" }, state: "APPROVED" },
        ]);
      return Response.json([{ filename: "app/app.ts" }, { filename: "src/workitems.ts" }]);
    },
  });
  expect(await client.pullReview(12)).toEqual({
    reviewRequired: true,
    changesRequested: true,
    paths: ["app/app.ts", "src/workitems.ts"],
  });
});

it("keeps a change request until the reviewer approves, and lets a comment or a dismissal clear it", async () => {
  const reviews = (state: string, login = "ada") => [{ user: { login }, state }];
  const client = (listed: unknown[]) =>
    githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (url) => {
        const text = String(url);
        if (text.endsWith("/pulls/12")) return Response.json({ requested_reviewers: [] });
        if (text.includes("/reviews")) return Response.json(listed);
        return Response.json([{ filename: "src/workitems.ts" }]);
      },
    });

  // A comment after a change request does not withdraw it: GitHub counts the last review that gave an opinion.
  const commented = [...reviews("CHANGES_REQUESTED"), ...reviews("COMMENTED")];
  expect((await client(commented).pullReview(12)).changesRequested).toBe(true);
  // The same reviewer's approval does withdraw it, as does an explicit dismissal.
  const approved = [...reviews("CHANGES_REQUESTED"), ...reviews("APPROVED")];
  expect((await client(approved).pullReview(12)).changesRequested).toBe(false);
  const dismissed = [...reviews("CHANGES_REQUESTED"), ...reviews("DISMISSED")];
  expect((await client(dismissed).pullReview(12)).changesRequested).toBe(false);
  // Another person's approval does not.
  const other = [...reviews("CHANGES_REQUESTED"), ...reviews("APPROVED", "kim")];
  expect((await client(other).pullReview(12)).changesRequested).toBe(true);
});

describe("review threads and pull request descriptions", () => {
  const threadsPage = (nodes: unknown[], endCursor: string | null) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
        },
      },
    },
  });

  it("finds the thread of a review comment across pages, replies to it and resolves it", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const pages = [
      threadsPage(
        [{ id: "T1", isResolved: true, comments: { nodes: [{ databaseId: 5, body: "a" }] } }],
        "c1",
      ),
      threadsPage(
        [
          {
            id: "T2",
            isResolved: false,
            comments: {
              nodes: [
                { databaseId: 6, body: "Typo." },
                { databaseId: 7, body: "b" },
              ],
            },
          },
        ],
        null,
      ),
    ];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (url, init) => {
        const body: unknown = init?.body === undefined ? undefined : JSON.parse(String(init.body));
        calls.push({ url: String(url), body });
        return new Response(
          JSON.stringify(String(url).endsWith("/graphql") ? (pages.shift() ?? { data: {} }) : {}),
        );
      },
    });
    expect(await client.reviewThread(12, 7)).toEqual({
      id: "T2",
      root: 6,
      resolved: false,
      bodies: ["Typo.", "b"],
    });
    expect(calls[1]!.body).toMatchObject({
      variables: { owner: "acme", name: "widgets", number: 12, after: "c1" },
    });
    await client.replyToReviewComment(12, 6, "Declined.");
    expect(calls[2]).toEqual({
      url: "https://api.github.com/repos/acme/widgets/pulls/12/comments/6/replies",
      body: { body: "Declined." },
    });
    await client.resolveReviewThread("T2");
    expect(calls[3]!.body).toMatchObject({ variables: { id: "T2" } });
  });

  it("withdraws enabled auto-merge and leaves a repeated withdrawal unchanged", async () => {
    let enabled = true;
    const methods: string[] = [];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (_url, init) => {
        const method = init?.method ?? "GET";
        methods.push(method);
        if (method === "POST") {
          enabled = false;
          return Response.json({ data: {} });
        }
        return Response.json({
          node_id: "PR12",
          auto_merge: enabled ? { enabled_by: "widget-bot" } : null,
        });
      },
    });
    await client.disableAutoMerge(12);
    await client.disableAutoMerge(12);
    expect(enabled).toBe(false);
    expect(methods).toEqual(["GET", "POST", "GET"]);
  });

  it("writes a pull request description only when the edit changes it", async () => {
    const methods: string[] = [];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (_url, init) => {
        methods.push(init?.method ?? "GET");
        return new Response(JSON.stringify({ body: "same" }));
      },
    });
    await client.editPullRequestBody(12, (body) => body);
    expect(methods).toEqual(["GET"]);
    await client.editPullRequestBody(12, (body) => `${body}!`);
    expect(methods).toEqual(["GET", "GET", "PATCH"]);
  });
});

describe("a branch's commits and a reviewer's account", () => {
  it("lists a branch's commits across pages, by login when GitHub links one and by email otherwise", async () => {
    const commit = (n: number) => ({
      sha: `s${n}`,
      commit: {
        message: `m${n}`,
        tree: { sha: `t${n}` },
        author: { email: `a${n}@example.com` },
        committer: { email: `c${n}@example.com` },
      },
      author: n === 1 ? { login: "dave" } : null,
      committer: null,
    });
    const pages = [Array.from({ length: 100 }, (_, n) => commit(n + 1)), [commit(101)]];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      // The second page answers only a request for it.
      fetch: async (url) =>
        new Response(
          JSON.stringify({
            commits: String(url).endsWith(`page=${3 - pages.length}`) ? pages.shift() : [],
          }),
        ),
    });
    const commits = await client.compareCommits("main", "superagent/7");
    expect(commits).toHaveLength(101);
    expect(commits[0]).toEqual({
      sha: "s1",
      tree: "t1",
      message: "m1",
      author: "dave",
      committer: "c1@example.com",
    });
  });

  it("reads an account's id and name, and no account for an unknown login", async () => {
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (url) =>
        String(url).endsWith("/users/alice")
          ? new Response(JSON.stringify({ id: 11, login: "alice", name: "Alice Liddell" }))
          : new Response("{}", { status: 404 }),
    });
    expect(await client.user("alice")).toEqual({ id: 11, name: "Alice Liddell" });
    expect(await client.user("nobody")).toBeNull();
  });
});

const sign = async (body: string, secret: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `sha256=${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

const commentPayload = {
  action: "created",
  repository: { full_name: "acme/widgets" },
  issue: { number: 7, title: "Typo in README", labels: [{ name: "agent-ok" }, "bug"] },
  comment: { id: 100, body: "@widget-bot please fix the typo", user: { login: "alice" } },
};

describe("GitHub deliveries", () => {
  it("accepts only a body signed with the webhook secret", async () => {
    const body = JSON.stringify(commentPayload);
    expect(await verifySignature(body, await sign(body, "hook-secret"), "hook-secret")).toBe(true);
    expect(await verifySignature(`${body} `, await sign(body, "hook-secret"), "hook-secret")).toBe(
      false,
    );
    expect(await verifySignature(body, await sign(body, "other"), "hook-secret")).toBe(false);
    expect(await verifySignature(body, null, "hook-secret")).toBe(false);
    // An unset secret verifies nothing, whatever the signature.
    expect(await verifySignature(body, await sign(body, "hook-secret"), "")).toBe(false);
  });

  it("reads a new comment into a trigger", () => {
    expect(parseEvent("issue_comment", commentPayload)).toEqual({
      kind: "comment",
      repo: "acme/widgets",
      trigger: {
        issue: 7,
        commentId: 100,
        author: "alice",
        body: "@widget-bot please fix the typo",
        title: "Typo in README",
        labels: ["agent-ok", "bug"],
      },
    });
  });

  it("reads a workflow that failed on a push, and ignores one that passed or ran for something else", () => {
    const delivery = (run: Record<string, unknown>) =>
      parseEvent("workflow_run", {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        workflow_run: {
          id: 901,
          name: "Deploy",
          head_branch: "main",
          head_sha: "abc123",
          html_url: "https://github.com/acme/widgets/actions/runs/901",
          event: "push",
          conclusion: "failure",
          ...run,
        },
      });
    expect(delivery({})).toEqual({
      kind: "run-failed",
      repo: "acme/widgets",
      run: {
        id: 901,
        workflow: "Deploy",
        branch: "main",
        sha: "abc123",
        url: "https://github.com/acme/widgets/actions/runs/901",
      },
    });
    expect(delivery({ conclusion: "success" })).toEqual({
      kind: "ignored",
      reason: "workflow_run did not fail",
    });
    // A deploy that starts when CI completes is chained to the push, and reports `workflow_run` as its cause.
    expect(delivery({ event: "workflow_run" })).toMatchObject({ kind: "run-failed" });
    expect(delivery({ event: "pull_request" })).toEqual({
      kind: "ignored",
      reason: "workflow_run not for a push",
    });
  });

  it("reads a new issue for triage", () => {
    expect(
      parseEvent("issues", {
        action: "opened",
        repository: { full_name: "acme/widgets" },
        issue: {
          number: 9,
          title: "greet() misspells Hello",
          body: "It says Helo.",
          user: { login: "carol" },
          labels: [{ name: "bug" }],
        },
      }),
    ).toEqual({
      kind: "opened",
      repo: "acme/widgets",
      issue: {
        issue: 9,
        title: "greet() misspells Hello",
        body: "It says Helo.",
        author: "carol",
        labels: ["bug"],
      },
    });
  });

  it("reads a review and a line comment of a pull request as feedback", () => {
    const repository = { full_name: "acme/widgets" };
    const pull_request = { number: 12 };
    expect(
      parseEvent("pull_request_review", {
        action: "submitted",
        repository,
        pull_request,
        review: {
          id: 5,
          state: "changes_requested",
          body: "Please rename it.",
          user: { login: "alice", type: "User" },
        },
      }),
    ).toEqual({
      kind: "feedback",
      repo: "acme/widgets",
      feedback: {
        pull: 12,
        id: "review-5",
        author: "alice",
        body: "Changes requested. Please rename it.",
        bot: false,
      },
    });
    expect(
      parseEvent("pull_request_review_comment", {
        action: "created",
        repository,
        pull_request,
        comment: {
          id: 6,
          path: "src/greet.js",
          body: "Typo here.",
          user: { login: "lint[bot]", type: "Bot" },
        },
      }),
    ).toEqual({
      kind: "feedback",
      repo: "acme/widgets",
      feedback: {
        pull: 12,
        id: "comment-6",
        author: "lint[bot]",
        body: "On src/greet.js: Typo here.",
        bot: true,
        reviewCommentId: 6,
      },
    });
    // A textless approval still reaches reviewer credit and delivery.
    expect(
      parseEvent("pull_request_review", {
        action: "submitted",
        repository,
        pull_request,
        review: { id: 7, state: "approved", body: null, user: { login: "alice" } },
      }),
    ).toMatchObject({
      kind: "feedback",
      feedback: { author: "alice", body: "Approved.", id: "review-7" },
    });
  });

  it("reads a closed issue and a closed work item pull request as the end of the work item", () => {
    const repository = { full_name: "acme/widgets" };
    expect(parseEvent("issues", { action: "closed", repository, issue: { number: 7 } })).toEqual({
      kind: "closed",
      repo: "acme/widgets",
      closed: { issue: 7 },
    });
    expect(
      parseEvent("pull_request", {
        action: "closed",
        repository,
        pull_request: { number: 12, head: { ref: "superagent/7" } },
      }),
    ).toEqual({
      kind: "closed",
      repo: "acme/widgets",
      closed: { branch: "superagent/7", pull: 12 },
    });
  });

  it("ignores edits, other events and malformed payloads", () => {
    expect(parseEvent("issue_comment", { ...commentPayload, action: "edited" })).toEqual({
      kind: "ignored",
      reason: "event issue_comment.edited",
    });
    expect(parseEvent("push", { repository: { full_name: "acme/widgets" } })).toEqual({
      kind: "ignored",
      reason: "event push.undefined",
    });
    expect(parseEvent("issue_comment", { ...commentPayload, comment: {} })).toEqual({
      kind: "ignored",
      reason: "malformed issue_comment",
    });
    expect(parseEvent("issue_comment", "nope")).toEqual({
      kind: "ignored",
      reason: "no repository",
    });
  });

  it("refuses an unsigned delivery at the webhook route and accepts a signed one", async () => {
    const body = JSON.stringify(commentPayload);
    const post = (headers: Record<string, string>) =>
      exports.default.fetch("https://agent.example/api/github/webhook", {
        method: "POST",
        body,
        headers: { "X-GitHub-Event": "issue_comment", ...headers },
      });

    expect((await post({})).status).toBe(401);
    expect((await post({ "X-Hub-Signature-256": await sign(body, "wrong") })).status).toBe(401);
    const accepted = await post({ "X-Hub-Signature-256": await sign(body, "test-webhook-secret") });
    expect(accepted.status).toBe(200);
    // This test deployment serves no repository, so the session takes no work.
    expect(await accepted.json()).toEqual({ result: "github not configured" });
  });
});

describe("reading CI state from GitHub", () => {
  /** A client whose fetch answers from a script and records every URL it was asked for. */
  const reading = (answer: (url: string) => Response) => {
    const urls: string[] = [];
    const client = githubClient({
      repo: "acme/widgets",
      token: "token",
      fetch: async (url) => {
        urls.push(String(url));
        return answer(String(url));
      },
    });
    return { client, urls };
  };

  it("resolves an abbreviated commit and reads the runs of that exact commit", async () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    const { client, urls } = reading((url) =>
      url.includes("/actions/runs")
        ? Response.json({
            total_count: 2,
            workflow_runs: [
              {
                id: 7,
                name: "CI",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/acme/widgets/actions/runs/7",
                event: "push",
                head_sha: head,
              },
              {
                id: 8,
                name: "deploy",
                status: "queued",
                conclusion: null,
                html_url: "https://github.com/acme/widgets/actions/runs/8",
                event: "workflow_run",
                head_sha: head,
              },
            ],
          })
        : Response.json({ sha: head }),
    );

    expect(await client.workflowRuns("3a2a0b6")).toEqual([
      {
        id: 7,
        workflow: "CI",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/acme/widgets/actions/runs/7",
        event: "push",
        sha: head,
      },
      {
        id: 8,
        workflow: "deploy",
        status: "queued",
        conclusion: null,
        url: "https://github.com/acme/widgets/actions/runs/8",
        event: "workflow_run",
        sha: head,
      },
    ]);
    // The abbreviated commit was resolved first, and the runs were filtered by the full one.
    expect(urls).toEqual([
      "https://api.github.com/repos/acme/widgets/commits/3a2a0b6",
      `https://api.github.com/repos/acme/widgets/actions/runs?head_sha=${head}&per_page=100`,
    ]);
  });

  it("refuses a run list GitHub will not answer, rather than returning an empty one", async () => {
    const { client } = reading(() => new Response("rate limited", { status: 403 }));
    await expect(client.workflowRuns("main")).rejects.toThrow(GitHubError);
  });

  it("reads a run's jobs and one job's log, with no log for a job GitHub no longer holds", async () => {
    const { client } = reading((url) => {
      if (url.endsWith("/jobs?per_page=100"))
        return Response.json({
          total_count: 2,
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
      // The log download GitHub answers is a redirect to a signed blob; a fetch that follows it returns the text.
      if (url.endsWith("/actions/jobs/12/logs"))
        return new Response("FAIL test/one.test.ts > case");
      return new Response("gone", { status: 404 });
    });

    expect(await client.runJobs(7)).toEqual([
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
    ]);
    expect(await client.jobLog(12)).toBe("FAIL test/one.test.ts > case");
    expect(await client.jobLog(11)).toBeNull();
  });

  it("reads a ref's checks with the job behind each Actions check, every page of them", async () => {
    const pages: string[] = [];
    const { client } = reading((url) => {
      const page = new URL(url).searchParams.get("page") ?? "1";
      pages.push(page);
      return Response.json({
        total_count: 102,
        // A full first page, as GitHub sends one: a failure past the hundred is on the second.
        check_runs:
          page === "1"
            ? Array.from({ length: 100 }, (_, index) => ({
                name: `shard-${index}`,
                status: "completed",
                conclusion: "success",
                html_url: `https://github.com/acme/widgets/runs/${index}`,
              }))
            : [
                {
                  name: "test",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/acme/widgets/runs/12",
                  details_url: "https://github.com/acme/widgets/actions/runs/7/job/12",
                  // A check's own summary, which is what says why it failed when no job log stands behind it.
                  output: { title: "pnpm test", summary: "1 test failed" },
                },
                // A check another app reports: no workflow run and no job behind it.
                {
                  name: "Devin Review",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/acme/widgets/runs/13",
                  details_url: "https://example.com/review",
                },
              ],
      });
    });

    const checks = await client.checkRuns("main");
    expect(checks).toHaveLength(102);
    // The job behind an Actions check is read from its details URL, so its log can be opened.
    expect(checks.at(-2)).toEqual({
      name: "test",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/acme/widgets/runs/12",
      detail: "pnpm test: 1 test failed",
      runId: 7,
      jobId: 12,
    });
    // An app's own check carries no workflow run and no job.
    expect(checks.at(-1)).toEqual({
      name: "Devin Review",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/acme/widgets/runs/13",
    });
    expect(pages).toEqual(["1", "2"]);
  });
});
