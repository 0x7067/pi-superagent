import { TemporaryTransportError } from "../sandbox/transport-failure.ts";

/**
 * The GitHub connector's one read: a GET of GitHub's API as the bot account, which the `gh` tool's read-only command
 * path goes through (src/github/gh.ts). Everything a bot writes to a repository it writes from the computer.
 */
export interface GitHubPort {
  /**
   * One GET at GitHub's API root (`/repos/…`, `/search/…`), answered with GitHub's own status and body rather than
   * thrown, so a caller reports a refusal as what it is.
   */
  api(path: string): Promise<ApiAnswer>;
}

export type ApiAnswer = {
  readonly status: number;
  readonly body: string;
  /** The path of the next page, when GitHub answered with one; absent when it holds no more. */
  readonly next?: string;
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

/** GitHub's REST API as one repository's bot account sees it. */
export function githubClient(options: {
  readonly token: string | (() => Promise<string>);
  readonly fetch?: typeof fetch;
}): GitHubPort {
  const send = options.fetch ?? fetch;
  const token = async () => (typeof options.token === "string" ? options.token : options.token());
  return {
    api: async (path) => {
      let response: Response;
      try {
        response = await send(`https://api.github.com${path}`, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${await token()}`,
            "User-Agent": "pi-superagent",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
      } catch (error) {
        // No response arrived: the read can be asked again, and the caller says so rather than reading it as empty.
        if (error instanceof TypeError)
          throw new TemporaryTransportError({
            message: "The GitHub connection failed before a response arrived",
          });
        throw error;
      }
      // GitHub's own words, whatever its status: a 404 or a rate limit is what the caller reports, not a throw that
      // would read as the resource being empty.
      const body = await response.text();
      const next = nextPage(response);
      return { status: response.status, body, ...(next === undefined ? {} : { next }) };
    },
  };
}
