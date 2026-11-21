import { lexer, type Token, type Tokens } from "marked";
import { botPost } from "./protocol.ts";

/**
 * What a chat's row in the sidebar says under its name: one line of the last thing its bot said, as Grok Bot's roster
 * shows "one line of the last message" (docs/research/grok-bot-reference.md, "The list"). It is plain text: the row is
 * one line of type, where Markdown's marks would show as themselves.
 */

/** How long the line is: a row draws one line of it and ellipsizes, so more would only travel. */
export const SAID_CHARACTERS = 160;

/**
 * What a transcript entry said, as the row reads it: a bot's answer, or a bot's post in a group chat. A person's own
 * message, a tool's result and the host's lines are no bot's words.
 */
export function entrySaid(entry: {
  readonly kind: string;
  readonly data?: unknown;
  readonly model?: readonly unknown[];
}): string | undefined {
  const posted = botPost(entry);
  if (posted !== undefined) return saidLine(posted.text);
  const first = entry.model?.[0];
  if (!isRecord(first) || first.role !== "assistant" || !Array.isArray(first.content))
    return undefined;
  const words = first.content
    .map((part: unknown) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .join("\n");
  const line = saidLine(words);
  return line === "" ? undefined : line;
}

/** The last thing said among entries, oldest first, or "" when nothing was. */
export const lastSaid = (entries: readonly Parameters<typeof entrySaid>[0][]): string => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const said = entrySaid(entries[index]!);
    if (said !== undefined) return said;
  }
  return "";
};

/** Markdown as one line of plain text, cut at `SAID_CHARACTERS` with an ellipsis. */
export function saidLine(markdown: string): string {
  const line = plainText(markdown);
  return line.length <= SAID_CHARACTERS ? line : `${line.slice(0, SAID_CHARACTERS - 1).trimEnd()}…`;
}

/**
 * Markdown's text without its marks, on one line: what a reader sees of it. CommonMark's own reading decides what is a
 * mark (marked's lexer): a code span's and a code block's words stay as written, a link and an image leave their words,
 * a table its cells, and a heading, a quote or a list its text.
 */
export function plainText(markdown: string): string {
  return decodeEntities(words(lexer(markdown, { gfm: true })))
    .replace(/\s+/gu, " ")
    .trim();
}

/** The words of a run of Markdown tokens: inline ones run on, and a block stands apart from its neighbours. */
const words = (tokens: readonly Token[]): string => tokens.map(word).join("");

function word(token: Token): string {
  switch (token.type) {
    case "codespan":
    case "escape":
    case "image":
      return token.text;
    case "code":
      return ` ${token.text} `;
    case "table":
      return ` ${[
        ...token.header.map((cell: Tokens.TableCell) => words(cell.tokens)),
        ...token.rows.flatMap((row: Tokens.TableCell[]) => row.map((cell) => words(cell.tokens))),
      ].join(" ")} `;
    case "list":
      return ` ${token.items.map((item: Tokens.ListItem) => words(item.tokens)).join(" ")} `;
    case "html":
      // A tag is markup; what it encloses is text of its own.
      return token.text.replace(/<[^>]*>/gu, token.block === true ? " " : "");
    case "paragraph":
    case "heading":
    case "blockquote":
      return ` ${words(token.tokens ?? [])} `;
    case "hr":
    case "space":
    case "br":
      return " ";
    default:
      return "tokens" in token && Array.isArray(token.tokens) && token.tokens.length > 0
        ? words(token.tokens)
        : "text" in token && typeof token.text === "string"
          ? token.text
          : "";
  }
}

/** The character references Markdown keeps in its text, as the characters they stand for. */
const decodeEntities = (text: string): string =>
  text.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/giu,
    (whole, name: string) => {
      const lower = name.toLowerCase();
      if (lower.startsWith("#")) {
        const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : Number(lower.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[lower] ?? whole;
    },
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
