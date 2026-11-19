import type { AdmissionMessage } from "../admission.ts";
import { imagesIn } from "../admission.ts";
import {
  httpTemporary,
  TemporaryTransportError,
  waitForTransport,
} from "../sandbox/transport-failure.ts";
/** The GitHub operations the agent performs, as the bot account. */
export interface GitHubPort {
  /** Text of a file at a ref; `null` when it does not exist. */
  readFile(path: string, ref?: string): Promise<string | null>;
  /** An issue's or pull request's comments, oldest first, with the ids they are written under. */
  comments(issue: number): Promise<IssueComment[]>;
  threadMessages(issue: number): Promise<AdmissionMessage[]>;
  /** Writes a new comment and returns the id it is written under. */
  comment(issue: number, body: string): Promise<number>;
  /** Rewrites a comment in place; `false` when GitHub no longer has it. */
  editComment(commentId: number, body: string): Promise<boolean>;
  /** The remote tip of `branch`, or `null` when the branch does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** URL of the open pull request from `branch`; `null` when there is none. */
  findPullRequest(branch: string): Promise<string | null>;
  createPullRequest(options: {
    readonly branch: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    /** Opens it as a draft. */
    readonly draft?: boolean;
  }): Promise<string>;
  /** Marks a draft pull request ready for review; one that is ready stays as it is. */
  markReady(number: number): Promise<void>;
  /** Turns an open pull request back into a draft; a draft, or one closed or merged, stays as it is. */
  markDraft(number: number): Promise<void>;
  /** Withdraws auto-merge before new input is assessed or a new head is pushed. */
  disableAutoMerge(number: number): Promise<void>;
  /** Title of an issue or pull request; `null` when it does not exist. */
  issueTitle(number: number): Promise<string | null>;
  /** An issue or pull request as a mention names it; `null` when the number does not exist. */
  issue(number: number): Promise<IssueInfo | null>;
  /** Closes a pull request. Closing a closed one changes nothing. */
  closePullRequest(number: number): Promise<"closed" | "merged">;
  /**
   * Reopens a closed pull request; `false` when GitHub refuses, as it does when its branch is gone or another open pull
   * request has the same branch.
   */
  reopenPullRequest(number: number): Promise<boolean>;
  /** A pull request as it stands now, with the checks of its head commit; `null` when it does not exist. */
  pullRequest(number: number): Promise<PullRequest | null>;
  /**
   * What the pull request's review says, and which files its change touches: the approval state a merge must not pass.
   * Read only where a merge is decided, never on a poll.
   */
  pullReview(number: number): Promise<PullReview>;
  /** The pull request's changes as a unified diff. */
  pullRequestDiff(number: number): Promise<string>;
  /**
   * Merges the pull request's head commit into its base, as the agent's own account, and answers what GitHub did with
   * it: the merge commit, or why it refused and changed nothing. Being told the head is what makes the merge a merge
   * of the commit the item verified: a head that moved on is refused rather than merged.
   */
  mergePullRequest(number: number, head: string): Promise<MergeResult>;
  /** Whether `login` has write access: admin or write permission, which GitHub also reports for maintainers. */
  canWrite(login: string): Promise<boolean>;
  /** Rewrites a pull request's description with `edit`; a description `edit` leaves unchanged is not written. */
  editPullRequestBody(
    number: number,
    edit: (body: string, head: string | undefined) => string,
  ): Promise<void>;
  /** The review thread that holds a review comment; `null` when no thread of the pull request holds it. */
  reviewThread(pull: number, commentId: number): Promise<ReviewThread | null>;
  /** Replies in a review thread through its root comment; GitHub refuses a reply to a reply. */
  replyToReviewComment(pull: number, rootCommentId: number, body: string): Promise<void>;
  /** Resolves a review thread by its node id; a resolved thread stays as it is. */
  resolveReviewThread(threadId: string): Promise<void>;
  /** The commits on `head` that `base` lacks, oldest first, as the branches stand now (at most 250). */
  compareCommits(base: string, head: string): Promise<BranchCommit[]>;
  /**
   * One read of the API root, which is what `gh api` reads: `path` is what follows `https://api.github.com`, such
   * as `/repos/o/n/actions/runs?per_page=20`, and the answer is GitHub's own: the status, the body (JSON text, or
   * the plain text of a body such as a job's log) and the path of the next page when GitHub paginates one. A path
   * GitHub refuses answers here with its status and words rather than throwing, so a caller reports what GitHub said
   * instead of guessing, and only a failure of the connection itself is thrown.
   */
  api(path: string): Promise<ApiAnswer>;
  /** A GitHub account's id and display name; `null` when no account has that login. */
  user(login: string): Promise<{ readonly id: number; readonly name: string | null } | null>;
}

/**
 * A commit of a branch. `author` and `committer` are GitHub logins when GitHub links the commit's emails to
 * accounts, and the emails themselves otherwise.
 */
export type BranchCommit = {
  readonly sha: string;
  /** The commit's tree: equal trees, equal content. */
  readonly tree: string;
  readonly message: string;
  readonly author: string;
  readonly committer: string;
};

/** A pull request's review thread: what resolving it takes, and what is already written in it. */
export type ReviewThread = {
  readonly id: string;
  /** The id of its first comment: GitHub takes replies only to that one, not to a reply. */
  readonly root: number;
  readonly resolved: boolean;
  /** The bodies of its comments, oldest first. */
  readonly bodies: readonly string[];
};

/** A comment as the thread holds it: what it says, and the id a rewrite of it goes to. */
export type IssueComment = {
  readonly id: number;
  readonly body: string;
};

export type IssueInfo = {
  readonly title: string;
  readonly labels: readonly string[];
  /** The number is a pull request, which is not an issue to work on. */
  readonly pullRequest: boolean;
  readonly closed: boolean;
};

/** What GitHub answered a merge request: the commit it made, or why it refused and changed nothing. */
export type MergeResult =
  | { readonly merged: true; readonly sha?: string }
  | { readonly merged: false; readonly reason: string };

/**
 * A pull request's review as GitHub holds it, and the files it touches. `reviewRequired` is a review that was asked
 * for and not given; `changesRequested` is the latest review of someone who asked for changes; `paths` are the
 * files the change touches, which a decision may weigh — the merge rule weighs them not at all.
 */
export type PullReview = {
  readonly reviewRequired: boolean;
  readonly changesRequested: boolean;
  readonly paths: readonly string[];
};

export type PullRequest = {
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "draft" | "merged" | "closed";
  readonly branch: string;
  /** The head commit, which the checks below belong to. */
  readonly head: string;
  /**
   * Whether GitHub can merge it as the branches stand: `false` for one that conflicts with its base, and absent or
   * `null` while GitHub is still working that out.
   */
  readonly mergeable?: boolean | null;
  readonly mergedSha?: string;
  /** The account that merged it, as GitHub names it; absent when GitHub does not say. */
  readonly mergedBy?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly files: number;
  /** Each check run of the head commit: its name and how it ended, or its status while it runs. */
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly result: string;
    /** What the check says about its result, when it says anything. */
    readonly detail?: string;
  }>;
  /**
   * Its head conflicts with its base branch, so GitHub will not merge it until the conflict is resolved: the flag its
   * watch reads to merge the base in rather than leaving it to a person.
   */
  readonly conflicts?: boolean;
};

/** GitHub's own answer to one read, as `gh api` would print it: the status, the body, and the next page's path. */
export type ApiAnswer = {
  readonly status: number;
  readonly body: string;
  /** The path of the next page, when GitHub answered with one; absent when it holds no more. */
  readonly next?: string;
};

/** The line that begins what the agent writes on GitHub. */
export const AUTOMATED_NOTICE = "_This is by an automated agent, not a human._";

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

/** GitHub's REST API for one repository. */
export function githubClient(options: {
  readonly repo: string;
  readonly token: string | (() => Promise<string>);
  readonly fetch?: typeof fetch;
}): GitHubPort {
  const send = options.fetch ?? fetch;
  const token = async () => (typeof options.token === "string" ? options.token : options.token());
  const request: typeof fetch = async (input, init) => {
    try {
      return await send(input, init);
    } catch (error) {
      // A missing HTTP response does not prove a mutation was rejected. Retry from the phase's reconciliation read.
      if (error instanceof TypeError)
        throw new TemporaryTransportError({
          message: "The GitHub connection failed before a response arrived",
        });
      throw error;
    }
  };
  const [owner, name] = options.repo.split("/");
  const call = async (path: string, init?: RequestInit, accept = "application/vnd.github+json") => {
    const response = await request(`https://api.github.com/repos/${options.repo}${path}`, {
      ...init,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${await token()}`,
        "User-Agent": "pi-superagent",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
    });
    return response;
  };
  const ok = async (response: Response, what: string): Promise<Response> => {
    if (response.ok) return response;
    const temporary = httpTemporary(response, Date.now());
    const message = `${what} failed: ${response.status} ${await response.text()}`;
    throw new GitHubError(
      response.status,
      message,
      temporary === undefined
        ? undefined
        : {
            cause: new TemporaryTransportError({ ...temporary, message }),
          },
    );
  };
  /** A GraphQL request, for what REST cannot do; GitHub reports its errors with status 200. */
  const graphql = async (
    query: string,
    variables: Record<string, unknown>,
    what: string,
  ): Promise<unknown> => {
    const response = await ok(
      await request("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await token()}`,
          "Content-Type": "application/json",
          "User-Agent": "pi-superagent",
        },
        body: JSON.stringify({ query, variables }),
      }),
      what,
    );
    const result = (await response.json()) as {
      data?: unknown;
      errors?: Array<{ message: string; type?: string }>;
    };
    if (result.errors !== undefined && result.errors.length > 0) {
      const message = `${what} failed: ${result.errors[0]!.message}`;
      if (result.errors.every((error) => error.type === "RATE_LIMITED"))
        throw new GitHubError(200, message, {
          cause: new TemporaryTransportError(
            waitForTransport(response.headers, message, Date.now()),
          ),
        });
      throw new GitHubError(200, message);
    }
    return result.data;
  };

  /** The path of the next page GitHub names in its `Link` header, or `undefined` when it holds no more. */
  const nextPage = (response: Response): string | undefined => {
    const link = response.headers.get("link") ?? "";
    const found = /<([^>]+)>;\s*rel="next"/.exec(link);
    if (found?.[1] === undefined) return undefined;
    try {
      const url = new URL(found[1]);
      return `${url.pathname}${url.search}`;
    } catch {
      return undefined;
    }
  };

  return {
    readFile: async (path, ref) => {
      const query = ref === undefined ? "" : `?ref=${encodeURIComponent(ref)}`;
      const response = await call(
        `/contents/${path}${query}`,
        undefined,
        "application/vnd.github.raw+json",
      );
      if (response.status === 404) return null;
      return (await ok(response, `read ${path}`)).text();
    },
    threadMessages: async (issue) => {
      const response = await ok(await call(`/issues/${issue}`), `read issue #${issue}`);
      const source = (await response.json()) as {
        title: string;
        body: string | null;
        user: { login: string };
      };
      const body = `${source.title}\n\n${source.body ?? ""}`;
      const messages: AdmissionMessage[] = [
        { id: `issue:${issue}`, author: source.user.login, text: body, images: imagesIn(body) },
      ];
      for (let page = 1; ; page++) {
        const result = await ok(
          await call(`/issues/${issue}/comments?per_page=100&page=${page}`),
          `read thread #${issue}`,
        );
        const comments = (await result.json()) as Array<{
          id: number;
          body: string | null;
          user: { login: string };
        }>;
        messages.push(
          ...comments.map((comment) => ({
            id: `comment:${comment.id}`,
            author: comment.user.login,
            text: comment.body ?? "",
            images: imagesIn(comment.body ?? ""),
          })),
        );
        if (comments.length < 100) return messages;
      }
    },
    comments: async (issue) => {
      const written: IssueComment[] = [];
      for (let page = 1; ; page++) {
        const response = await ok(
          await call(`/issues/${issue}/comments?per_page=100&page=${page}`),
          `list comments of #${issue}`,
        );
        const comments = (await response.json()) as Array<{ id: number; body?: string | null }>;
        written.push(...comments.map((comment) => ({ id: comment.id, body: comment.body ?? "" })));
        if (comments.length < 100) return written;
      }
    },
    comment: async (issue, body) => {
      const created = await ok(
        await call(`/issues/${issue}/comments`, { method: "POST", body: JSON.stringify({ body }) }),
        `comment on #${issue}`,
      );
      const written = (await created.json()) as { id?: unknown };
      if (typeof written.id !== "number") throw new Error(`comment on #${issue}: no id`);
      return written.id;
    },
    editComment: async (commentId, body) => {
      const response = await call(`/issues/comments/${commentId}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      });
      // Gone from GitHub: the caller writes its words somewhere new rather than losing them.
      if (response.status === 404) return false;
      await ok(response, `edit comment ${commentId}`);
      return true;
    },
    branchHead: async (branch) => {
      const response = await call(`/branches/${encodeURIComponent(branch)}`);
      if (response.status === 404) return null;
      const data: unknown = await (await ok(response, `look up branch ${branch}`)).json();
      const commit =
        typeof data === "object" && data !== null && "commit" in data ? data.commit : undefined;
      if (
        typeof commit !== "object" ||
        commit === null ||
        !("sha" in commit) ||
        typeof commit.sha !== "string"
      )
        throw new Error(`look up branch ${branch}: missing commit SHA`);
      return commit.sha;
    },
    findPullRequest: async (branch) => {
      const response = await ok(
        await call(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`),
        `find pull request of ${branch}`,
      );
      const pulls = (await response.json()) as Array<{ html_url: string }>;
      return pulls[0]?.html_url ?? null;
    },
    createPullRequest: async ({ branch, base, title, body, draft }) => {
      const response = await ok(
        await call("/pulls", {
          method: "POST",
          body: JSON.stringify({ head: branch, base, title, body, draft: draft === true }),
        }),
        `open pull request of ${branch}`,
      );
      return ((await response.json()) as { html_url: string }).html_url;
    },
    markReady: async (number) => {
      const found = await ok(await call(`/pulls/${number}`), `read pull request #${number}`);
      const pull = (await found.json()) as { node_id: string; draft?: boolean; state: string };
      if (pull.draft !== true || pull.state !== "open") return;
      // REST cannot take a pull request out of draft; GraphQL can.
      await graphql(
        "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }",
        { id: pull.node_id },
        `mark pull request #${number} ready`,
      );
    },
    markDraft: async (number) => {
      const found = await ok(await call(`/pulls/${number}`), `read pull request #${number}`);
      const pull = (await found.json()) as { node_id: string; draft?: boolean; state: string };
      if (pull.draft === true || pull.state !== "open") return;
      // REST cannot turn a pull request into a draft; GraphQL can.
      await graphql(
        "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }",
        { id: pull.node_id },
        `mark pull request #${number} a draft`,
      );
    },
    disableAutoMerge: async (number) => {
      const found = await ok(await call(`/pulls/${number}`), `read pull request #${number}`);
      const pull = (await found.json()) as { node_id: string; auto_merge?: unknown };
      if (pull.auto_merge == null) return;
      await graphql(
        "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
        { id: pull.node_id },
        `withdraw auto-merge of pull request #${number}`,
      );
    },
    issueTitle: async (number) => {
      const response = await call(`/issues/${number}`);
      if (response.status === 404) return null;
      return ((await (await ok(response, `read #${number}`)).json()) as { title: string }).title;
    },
    issue: async (number) => {
      const response = await call(`/issues/${number}`);
      if (response.status === 404) return null;
      const found: unknown = await (await ok(response, `read #${number}`)).json();
      if (typeof found !== "object" || found === null)
        throw new Error(`read #${number}: not an issue`);
      const title: unknown = Reflect.get(found, "title");
      const labels: unknown = Reflect.get(found, "labels");
      if (typeof title !== "string") throw new Error(`read #${number}: no title`);
      return {
        title,
        labels: Array.isArray(labels)
          ? labels.flatMap((label: unknown) => {
              const name: unknown =
                typeof label === "string"
                  ? label
                  : typeof label === "object" && label !== null
                    ? Reflect.get(label, "name")
                    : undefined;
              return typeof name === "string" ? [name] : [];
            })
          : [],
        pullRequest: Reflect.get(found, "pull_request") !== undefined,
        closed: Reflect.get(found, "state") === "closed",
      };
    },
    closePullRequest: async (number) => {
      const found = await ok(await call(`/pulls/${number}`), `read pull request #${number}`);
      const pull = (await found.json()) as { state: string; merged?: boolean };
      if (pull.merged === true) return "merged";
      if (pull.state !== "open") return "closed";
      const updated = await ok(
        await call(`/pulls/${number}`, {
          method: "PATCH",
          body: JSON.stringify({ state: "closed" }),
        }),
        `close pull request #${number}`,
      );
      return ((await updated.json()) as { merged?: boolean }).merged === true ? "merged" : "closed";
    },
    reopenPullRequest: async (number) => {
      const response = await call(`/pulls/${number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "open" }),
      });
      if (response.status === 422) return false;
      await ok(response, `reopen pull request #${number}`);
      return true;
    },
    pullRequest: async (number) => {
      const found = await call(`/pulls/${number}`);
      if (found.status === 404) return null;
      const pull = (await (await ok(found, `read pull request #${number}`)).json()) as {
        title: string;
        body: string | null;
        state: "open" | "closed";
        draft?: boolean;
        merged?: boolean;
        merge_commit_sha?: string | null;
        merged_by?: { login?: string } | null;
        mergeable?: boolean | null;
        mergeable_state?: string;
        additions: number;
        deletions: number;
        changed_files: number;
        head: { ref: string; sha: string };
      };
      // Every check run of the head, page by page: the first hundred are not the whole evidence, and a failure past
      // them must still block a merge.
      const runs: Array<{
        name: string;
        status: string;
        conclusion: string | null;
        output?: { title?: string | null; summary?: string | null };
      }> = [];
      for (let page = 1; ; page++) {
        const listed = (await (
          await ok(
            await call(`/commits/${pull.head.sha}/check-runs?per_page=100&page=${page}`),
            `read checks of pull request #${number}`,
          )
        ).json()) as {
          total_count?: number;
          check_runs: typeof runs;
        };
        runs.push(...listed.check_runs);
        // A page that is not full, or a count that is met, ends it: GitHub caps the page at a hundred.
        if (listed.check_runs.length < 100 || runs.length >= (listed.total_count ?? 0)) break;
      }
      return {
        title: pull.title,
        body: pull.body ?? "",
        state:
          pull.merged === true
            ? "merged"
            : pull.state === "closed"
              ? "closed"
              : pull.draft === true
                ? "draft"
                : "open",
        branch: pull.head.ref,
        head: pull.head.sha,
        ...(pull.merge_commit_sha ? { mergedSha: pull.merge_commit_sha } : {}),
        ...(typeof pull.merged_by?.login === "string" ? { mergedBy: pull.merged_by.login } : {}),
        ...(pull.mergeable === undefined ? {} : { mergeable: pull.mergeable }),
        additions: pull.additions,
        deletions: pull.deletions,
        files: pull.changed_files,
        // GitHub computes mergeability in the background and answers `null` until it has: a look reads the
        // conflict only when GitHub says there is one.
        ...(pull.mergeable === false || pull.mergeable_state === "dirty"
          ? { conflicts: true }
          : {}),
        checks: runs.map((run) => {
          const detail = [run.output?.title, run.output?.summary]
            .filter((part): part is string => typeof part === "string" && part !== "")
            .join(": ");
          return {
            name: run.name,
            result: run.conclusion ?? run.status,
            ...(detail === "" ? {} : { detail }),
          };
        }),
      };
    },
    pullReview: async (number) => {
      const found = await ok(
        await call(`/pulls/${number}`),
        `read the review state of pull request #${number}`,
      );
      const pull = (await found.json()) as {
        requested_reviewers?: unknown[] | null;
        requested_teams?: unknown[] | null;
      };
      // Every page of the reviews. GitHub counts the latest review of each person that gave an opinion: a plain
      // comment, and a dismissal, neither approve nor withdraw a change request.
      const reviews: Array<{ login?: string; state?: string }> = [];
      for (let page = 1; ; page++) {
        const listed = (await (
          await ok(
            await call(`/pulls/${number}/reviews?per_page=100&page=${page}`),
            `read the reviews of pull request #${number}`,
          )
        ).json()) as Array<{ user?: { login?: string } | null; state?: string }>;
        reviews.push(
          ...listed.map((review) => ({ login: review.user?.login, state: review.state })),
        );
        if (listed.length < 100) break;
      }
      const latest = new Map<string, string>();
      for (const review of reviews) {
        if (review.login === undefined) continue;
        if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED")
          latest.set(review.login, review.state);
        // A dismissed review is the team taking its own request back; a comment leaves it standing.
        else if (review.state === "DISMISSED") latest.delete(review.login);
      }
      const files: string[] = [];
      for (let page = 1; ; page++) {
        const listed = (await (
          await ok(
            await call(`/pulls/${number}/files?per_page=100&page=${page}`),
            `read the files of pull request #${number}`,
          )
        ).json()) as Array<{ filename?: string }>;
        files.push(
          ...listed.flatMap((file) => (file.filename === undefined ? [] : [file.filename])),
        );
        if (listed.length < 100) break;
      }
      return {
        reviewRequired:
          (pull.requested_reviewers?.length ?? 0) > 0 || (pull.requested_teams?.length ?? 0) > 0,
        changesRequested: [...latest.values()].includes("CHANGES_REQUESTED"),
        paths: files,
      };
    },
    compareCommits: async (base, head) => {
      type Person = { login?: string } | null;
      type Signature = { email?: string } | null;
      const commits: BranchCommit[] = [];
      const what = `compare ${head} with ${base}`;
      // GitHub lists at most 250 commits of a comparison, 100 to a page.
      for (let page = 1; ; page++) {
        const response = await ok(
          await call(`/compare/${encodeURI(`${base}...${head}`)}?per_page=100&page=${page}`),
          what,
        );
        const listed = (
          (await response.json()) as {
            commits: Array<{
              sha: string;
              commit: {
                message: string;
                tree: { sha: string };
                author: Signature;
                committer: Signature;
              };
              author: Person;
              committer: Person;
            }>;
          }
        ).commits;
        commits.push(
          ...listed.map((commit) => ({
            sha: commit.sha,
            tree: commit.commit.tree.sha,
            message: commit.commit.message,
            author: commit.author?.login ?? commit.commit.author?.email ?? "",
            committer: commit.committer?.login ?? commit.commit.committer?.email ?? "",
          })),
        );
        if (listed.length < 100) return commits;
      }
    },
    api: async (path) => {
      const response = await request(`https://api.github.com${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${await token()}`,
          "User-Agent": "pi-superagent",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      // GitHub's own words, whatever its status: a 404 or a rate limit is what the caller reports, not a throw that
      // would read as the resource being empty.
      const body = await response.text();
      const next = nextPage(response);
      return { status: response.status, body, ...(next === undefined ? {} : { next }) };
    },
    user: async (login) => {
      const response = await send(`https://api.github.com/users/${encodeURIComponent(login)}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${await token()}`,
          "User-Agent": "pi-superagent",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (response.status === 404) return null;
      const user = (await (await ok(response, `read user ${login}`)).json()) as {
        id: number;
        name?: string | null;
      };
      return { id: user.id, name: user.name ?? null };
    },
    canWrite: async (login) => {
      const response = await call(`/collaborators/${encodeURIComponent(login)}/permission`);
      if (response.status === 404) return false;
      const body = (await (await ok(response, `read the permission of ${login}`)).json()) as {
        permission?: string;
      };
      return body.permission === "admin" || body.permission === "write";
    },
    editPullRequestBody: async (number, edit) => {
      const found = await ok(await call(`/pulls/${number}`), `read pull request #${number}`);
      const pull = (await found.json()) as { body: string | null; head?: { sha?: string } };
      const current = pull.body ?? "";
      const body = edit(current, pull.head?.sha);
      if (body === current) return;
      await ok(
        await call(`/pulls/${number}`, { method: "PATCH", body: JSON.stringify({ body }) }),
        `update the description of pull request #${number}`,
      );
    },
    reviewThread: async (pull, commentId) => {
      type Page = {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: Array<{
                id: string;
                isResolved: boolean;
                comments: { nodes: Array<{ databaseId: number | null; body: string }> };
              }>;
            };
          } | null;
        } | null;
      };
      let after: string | null = null;
      for (;;) {
        const page = (await graphql(
          "query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved comments(first: 100) { nodes { databaseId body } } } } } } }",
          { owner, name, number: pull, after },
          `read the review threads of pull request #${pull}`,
        )) as Page;
        const threads = page.repository?.pullRequest?.reviewThreads;
        if (threads === undefined) return null;
        const thread = threads.nodes.find((node) =>
          node.comments.nodes.some((comment) => comment.databaseId === commentId),
        );
        if (thread !== undefined) {
          return {
            id: thread.id,
            root: thread.comments.nodes[0]?.databaseId ?? commentId,
            resolved: thread.isResolved,
            bodies: thread.comments.nodes.map((comment) => comment.body),
          };
        }
        if (!threads.pageInfo.hasNextPage) return null;
        after = threads.pageInfo.endCursor;
      }
    },
    replyToReviewComment: async (pull, commentId, body) => {
      await ok(
        await call(`/pulls/${pull}/comments/${commentId}/replies`, {
          method: "POST",
          body: JSON.stringify({ body }),
        }),
        `reply to review comment ${commentId}`,
      );
    },
    resolveReviewThread: async (threadId) => {
      await graphql(
        "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }",
        { id: threadId },
        `resolve review thread ${threadId}`,
      );
    },
    pullRequestDiff: async (number) =>
      (
        await ok(
          await call(`/pulls/${number}`, undefined, "application/vnd.github.diff"),
          `read the diff of pull request #${number}`,
        )
      ).text(),
    mergePullRequest: async (number, head) => {
      const response = await call(`/pulls/${number}/merge`, {
        method: "PUT",
        body: JSON.stringify({ sha: head, merge_method: "merge" }),
      });
      // Read through a copy: `ok` reads the body again to classify a temporary failure and keep GitHub's words.
      const answer = (await response
        .clone()
        .json()
        .catch(() => ({}))) as {
        merged?: boolean;
        sha?: string;
        message?: string;
      };
      if (response.ok) {
        // GitHub answers 200 for a merge it made, and for one it finds already made.
        if (answer.merged !== true)
          return { merged: false, reason: "GitHub did not merge the pull request" };
        return answer.sha === undefined ? { merged: true } : { merged: true, sha: answer.sha };
      }
      // A refusal is GitHub's answer, not a failure of the call: the head moved, a rule of the branch is unmet, the
      // branch is protected or the pull request is not mergeable. Anything else is retried by the phase that asked.
      if ([404, 405, 409, 422].includes(response.status))
        return {
          merged: false,
          reason: answer.message ?? `GitHub refused the merge (HTTP ${response.status})`,
        };
      await ok(response, `merge pull request #${number}`);
      return { merged: false, reason: "GitHub did not merge the pull request" };
    },
  };
}
