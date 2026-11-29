import type { Result, Sources } from "../app.contract.d.ts";
import {
  disconnected,
  type CommandAcknowledgements,
} from "../shared/client/command-acknowledgements.ts";
import { MAX_SEARCH_TERM_CHARACTERS, type SearchMatch } from "../shared/protocol.ts";

type Found = Omit<Result<"searchSession">, "scope" | "query">;
type SearchRow = Pick<Result<"follow">["rows"][number], "id" | "kind" | "title">;
type SearchSession = {
  readonly acknowledgements: Pick<CommandAcknowledgements, "request">;
  readonly error: () => string | undefined;
  readonly rows: () => readonly SearchRow[];
};

const plainMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]()#+!|<>~&-]/g, "\\$&");

const boldTerm = (snippet: string, term: string): string => {
  const needle = term.trim().toLowerCase();
  const index = needle === "" ? -1 : snippet.toLowerCase().indexOf(needle);
  if (index === -1) return plainMarkdown(snippet);
  const end = index + needle.length;
  return `${plainMarkdown(snippet.slice(0, index))}**${plainMarkdown(snippet.slice(index, end))}**${plainMarkdown(snippet.slice(end))}`;
};

const foundOf = (
  rows: readonly SearchRow[],
  term: string,
  matches: readonly SearchMatch[],
  truncated: boolean,
): Found => {
  const namedMap = new Map(rows.map((row) => [row.id, row]));
  return {
    term,
    error: "",
    truncated,
    results: matches.map((match) => {
      const row = namedMap.get(match.conversationId);
      const snippet = boldTerm(match.snippet.replace(/\s+/g, " ").trim(), term);
      return {
        key: `${match.conversationId}-${match.entryId}`,
        conversationId: match.conversationId,
        entryId: match.entryId,
        title: row?.title ?? `Conversation ${match.conversationId}`,
        kind: row?.kind ?? "chat",
        who: match.role === "assistant" ? "Agent" : (match.author ?? "Agent's work"),
        snippet,
        at: match.at,
      };
    }),
  };
};

/** Search the current workspace's messages and annotate the matches with its sidebar names. */
export const searchSources = (
  session: (scope: string) => SearchSession | undefined,
): Pick<Sources, "searchSession"> => ({
  searchSession: async ([scope, query]) => {
    const workspace = session(scope);
    const envelope = { scope, query };
    const failed = (error: string, term = query): Result<"searchSession"> => ({
      ...envelope,
      term,
      error,
      truncated: false,
      results: [],
    });
    if (workspace === undefined) return failed(disconnected().error);
    const asked = query.trim().slice(0, MAX_SEARCH_TERM_CHARACTERS);
    if (asked === "") return failed("");
    const receipt = await workspace.acknowledgements.request(
      { type: "session.search", term: asked },
      { replacePending: true },
    );
    if (!receipt.ok) {
      if ("reason" in receipt && receipt.reason === "not-sent")
        return failed(workspace.error() ?? receipt.error.message);
      return failed(receipt.error.message, asked);
    }
    if (receipt.command !== "session.search")
      return failed("The session returned an unexpected search reply.", asked);
    return {
      ...envelope,
      ...foundOf(workspace.rows(), asked, receipt.matches, receipt.truncated === true),
    };
  },
});
