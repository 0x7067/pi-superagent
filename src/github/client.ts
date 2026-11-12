/** The GitHub operations the agent performs, as the bot account. */
export interface GitHubPort {
  /** Text of a file at a ref; `null` when it does not exist. */
  readFile(path: string, ref?: string): Promise<string | null>;
  /** Bodies of an issue's comments, oldest first. */
  commentBodies(issue: number): Promise<string[]>;
  comment(issue: number, body: string): Promise<void>;
  /** Reacts to a comment as the bot. GitHub keeps one reaction of a kind per account, so repeating it changes nothing. */
  react(commentId: number, reaction: "eyes"): Promise<void>;
  /** URL of the open pull request from `branch`; `null` when there is none. */
  findPullRequest(branch: string): Promise<string | null>;
  createPullRequest(options: {
    readonly branch: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  }): Promise<string>;
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** GitHub's REST API for one repository. */
export function githubClient(options: {
  readonly repo: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}): GitHubPort {
  const send = options.fetch ?? fetch;
  const [owner] = options.repo.split("/");
  const call = async (path: string, init?: RequestInit, accept = "application/vnd.github+json") => {
    const response = await send(`https://api.github.com/repos/${options.repo}${path}`, {
      ...init,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${options.token}`,
        "User-Agent": "pi-superagent",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
    });
    return response;
  };
  const ok = async (response: Response, what: string): Promise<Response> => {
    if (response.ok) return response;
    throw new GitHubError(
      response.status,
      `${what} failed: ${response.status} ${await response.text()}`,
    );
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
    commentBodies: async (issue) => {
      const bodies: string[] = [];
      for (let page = 1; ; page++) {
        const response = await ok(
          await call(`/issues/${issue}/comments?per_page=100&page=${page}`),
          `list comments of #${issue}`,
        );
        const comments = (await response.json()) as Array<{ body?: string | null }>;
        bodies.push(...comments.map((comment) => comment.body ?? ""));
        if (comments.length < 100) return bodies;
      }
    },
    comment: async (issue, body) => {
      await ok(
        await call(`/issues/${issue}/comments`, { method: "POST", body: JSON.stringify({ body }) }),
        `comment on #${issue}`,
      );
    },
    react: async (commentId, reaction) => {
      await ok(
        await call(`/issues/comments/${commentId}/reactions`, {
          method: "POST",
          body: JSON.stringify({ content: reaction }),
        }),
        `react to comment ${commentId}`,
      );
    },
    findPullRequest: async (branch) => {
      const response = await ok(
        await call(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`),
        `find pull request of ${branch}`,
      );
      const pulls = (await response.json()) as Array<{ html_url: string }>;
      return pulls[0]?.html_url ?? null;
    },
    createPullRequest: async ({ branch, base, title, body }) => {
      const response = await ok(
        await call("/pulls", {
          method: "POST",
          body: JSON.stringify({ head: branch, base, title, body }),
        }),
        `open pull request of ${branch}`,
      );
      return ((await response.json()) as { html_url: string }).html_url;
    },
  };
}
