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
 * Markdown's text without its marks, on one line: a code span keeps its words as written, and around it the marks of
 * blocks (headings, quotes, lists, rules, tables, fences) and of inline text (emphasis, links, images, escapes) go.
 */
export function plainText(markdown: string): string {
  const blocks = markdown
    .split("\n")
    // A fence's own line says nothing; the code inside it does.
    .filter((line) => !/^\s*(```|~~~)/u.test(line))
    // A thematic break, and a table's row of dashes, are no words.
    .filter((line) => !/^\s*([-*_])(\s*\1){2,}\s*$/u.test(line))
    .filter((line) => !/^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/u.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}(>\s?)+/u, "")
        .replace(/^\s{0,3}#{1,6}\s+/u, "")
        .replace(/^\s*([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/u, "")
        // A table's cells: the pipes between them are its layout.
        .replace(/^\s*\|(.*)\|\s*$/u, (_, cells: string) => cells.split("|").join(" ")),
    )
    .join("\n");
  // A code span's words are what it shows; only its backticks go, and nothing inside it is read as a mark.
  const parts = blocks.split(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/u);
  let text = "";
  for (let index = 0; index < parts.length; index += 3) {
    text += inline(parts[index]!);
    if (index + 2 < parts.length) text += parts[index + 2]!.trim();
  }
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * The inline marks of text outside code spans. An escaped character is its own character, never a mark: it is held as
 * a private-use character while the marks go, and given back after.
 */
const inline = (text: string): string =>
  text
    .replace(/\\([\\`*_{}[\]()#+\-.!>|~])/gu, (_, mark: string) =>
      String.fromCharCode(HELD + mark.charCodeAt(0)),
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/gu, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/gu, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/gu, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/gu, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/gu, "$1")
    .replace(/[\uE000-\uE07F]/gu, (held) => String.fromCharCode(held.charCodeAt(0) - HELD));

/** Where an escaped ASCII character is held while the marks go: the private-use area, which no answer writes. */
const HELD = 0xe000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
