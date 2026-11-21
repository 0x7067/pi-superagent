/**
 * The catalog of apps a person adds from **Connect apps** (docs/adr/0002-connectors.md): code, reviewed like code and
 * versioned with the Worker, as Grok Bot's catalog is a list a person browses and searches
 * (https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app).
 *
 * An entry names the app and how it connects:
 * - `mcp`: the provider's hosted MCP server, signed in with OAuth 2.1 as the MCP authorization spec has it. The
 *   provider writes the tools; the sign-in registers this deployment as a client by itself (a client ID metadata
 *   document, else dynamic client registration), so no app is registered by the owner.
 * - `token`: the provider's REST API with a token the person pastes, sent in a header to the hosts the entry names, as
 *   today's GitHub and Slack connectors are. Phase 2 replaces the paste with the provider's sign-in.
 *
 * An entry is listed only once a sign-in to it worked for real on the verify deployment (`verified`): no client of
 * ours had registered with any of these servers before, so a server's redirect-URI policy is unproven until then.
 */

export type CatalogCategory =
  | "Productivity"
  | "Engineering"
  | "Design"
  | "Finance"
  | "Customer support"
  | "Communication";

export type CatalogEntry = {
  /** The app's id, and the short name in its tools' names: `mcp__<id>__<tool>`. Lowercase, 20 characters at most. */
  readonly id: string;
  /** As a person reads it: "Linear". */
  readonly title: string;
  /** One line of what it does, as Grok Bot's rows have: "Search, read, draft, and manage email". */
  readonly line: string;
  readonly category: CatalogCategory;
  /** The provider's home, whose favicon the app shows as the app's picture. */
  readonly site: string;
  /** Whether it takes several accounts by label (Grok Bot's **Add Another Account**), or one at a time. */
  readonly accounts: "one" | "many";
  /** Shown under **Featured**. */
  readonly featured?: boolean;
  /** The date a real sign-in to it worked on the verify deployment; an entry without one is not listed. */
  readonly verified?: string;
  /** Who signs, from what the provider answers. */
  readonly connect:
    | {
        readonly kind: "mcp";
        /** The hosted MCP server, Streamable HTTP. Its OAuth token signs requests under this URL only. */
        readonly url: string;
      }
    | {
        readonly kind: "token";
        /** The hosts the token signs, exactly. */
        readonly hosts: readonly string[];
        readonly header: string;
        readonly prefix: string;
        /** What the token field asks for: "A personal access token (ghp_…)". */
        readonly hint: string;
      };
};

/** The apps a person adds with a pasted token: the two today's connectors were, kept for the accounts they hold. */
const TOKEN_APPS: readonly CatalogEntry[] = [
  {
    id: "github",
    title: "GitHub",
    line: "Read and change repositories, issues and pull requests",
    category: "Engineering",
    site: "https://github.com",
    accounts: "one",
    featured: true,
    verified: "2026-11-21",
    // https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api
    connect: {
      kind: "token",
      hosts: ["api.github.com", "uploads.github.com"],
      header: "Authorization",
      prefix: "Bearer ",
      hint: "A personal access token (github_pat_… or ghp_…)",
    },
  },
  {
    id: "slack",
    title: "Slack",
    line: "Read channels and post messages as your Slack app",
    category: "Communication",
    site: "https://slack.com",
    accounts: "one",
    featured: true,
    verified: "2026-11-21",
    // https://api.slack.com/web#authentication
    connect: {
      kind: "token",
      hosts: ["slack.com"],
      header: "Authorization",
      prefix: "Bearer ",
      hint: "The Slack app's bot token (xoxb-…)",
    },
  },
];

/** The hosted MCP servers of phase 1 (ADR 0002, "The first catalog"), each listed once proven by a sign-in. */
const MCP_APPS: readonly CatalogEntry[] = [];

export const CATALOG: readonly CatalogEntry[] = [...TOKEN_APPS, ...MCP_APPS];

/** The entries a person sees: the verified ones. */
export const listedEntries = (catalog: readonly CatalogEntry[]): CatalogEntry[] =>
  catalog.filter((entry) => entry.verified !== undefined);

export const catalogEntry = (
  catalog: readonly CatalogEntry[],
  id: string,
): CatalogEntry | undefined => catalog.find((entry) => entry.id === id);

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9.]+/u)
    .filter((word) => word !== "");

/**
 * The listed entries that match `query`, best first: its id or title exactly, then a title that starts with it, then
 * every word of it in the title, id, category or line. "Add the Linear app" finds Linear.
 */
export function searchCatalog(catalog: readonly CatalogEntry[], query: string): CatalogEntry[] {
  const asked = words(query).filter(
    (word) => !["the", "app", "add", "my", "a", "an", "connect", "to", "account"].includes(word),
  );
  if (asked.length === 0) return [];
  const phrase = asked.join(" ");
  const scored = listedEntries(catalog).flatMap((entry) => {
    const title = entry.title.toLowerCase();
    const haystack = words(`${entry.id} ${entry.title} ${entry.category} ${entry.line}`);
    const score =
      entry.id === phrase || title === phrase
        ? 3
        : title.startsWith(phrase) || asked.some((word) => word === entry.id)
          ? 2
          : asked.every((word) => haystack.some((each) => each.startsWith(word)))
            ? 1
            : 0;
    return score === 0 ? [] : [{ entry, score }];
  });
  return scored.sort((a, b) => b.score - a.score).map(({ entry }) => entry);
}
