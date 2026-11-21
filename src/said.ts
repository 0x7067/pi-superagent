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
 * Markdown's text without its marks, on one line. What is literal stays as written: a code span's and a fenced block's
 * words, and an escaped character. Around them the marks of blocks (headings, quotes, lists, rules, tables, fences)
 * and of inline text (emphasis, links, images) go, a link and an image leaving their words.
 */
export function plainText(markdown: string): string {
  // A literal is held as one private-use character while the marks go, so no mark reads it, and given back at the end.
  const held: string[] = [];
  const hold = (literal: string): string =>
    held.length < HELD_SLOTS ? String.fromCharCode(HELD + held.push(literal) - 1) : literal;
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) fence = marker;
    else if (fence !== undefined && marker?.startsWith(fence[0]!) && marker.length >= fence.length)
      fence = undefined;
    // A fence's own line says nothing; the code inside it is literal.
    else if (fence !== undefined) lines.push(hold(line));
    else lines.push(line);
  }
  // Left to right, so an escaped backtick opens no code span and a backslash inside one is the code's own.
  const literal = lines
    .join("\n")
    .replace(
      /\\([!-/:-@[-`{-~])|(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/gu,
      (_, escaped, _ticks, code) => hold(escaped ?? (code as string).trim()),
    )
    .split("\n");
  // A table is the lines around its row of dashes: its pipes are its layout, with or without the outer ones.
  const table = new Set<number>();
  literal.forEach((line, index) => {
    if (!DIVIDER.test(line)) return;
    table.add(index);
    for (let up = index - 1; up >= 0 && literal[up]!.includes("|"); up -= 1) table.add(up);
    for (let down = index + 1; down < literal.length && literal[down]!.includes("|"); down += 1)
      table.add(down);
  });
  const text = literal
    .flatMap((line, index) =>
      // A thematic break and a table's row of dashes are no words.
      DIVIDER.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/u.test(line)
        ? []
        : [
            (table.has(index) ? line.split("|").join(" ") : line)
              .replace(/^\s{0,3}(>\s?)+/u, "")
              .replace(/^\s{0,3}#{1,6}\s+/u, "")
              .replace(/^\s*([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/u, ""),
          ],
    )
    .join("\n")
    .replace(new RegExp(`!\\[([^\\]]*)\\]${DESTINATION}`, "gu"), "$1")
    .replace(new RegExp(`\\[([^\\]]+)\\]${DESTINATION}`, "gu"), "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/gu, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/gu, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/gu, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/gu, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/gu, "$1");
  return text
    .replace(/[\uE000-\uF8FF]/gu, (slot) => held[slot.charCodeAt(0) - HELD] ?? slot)
    .replace(/\s+/gu, " ")
    .trim();
}

/** Where literals are held while the marks go: the private-use area, which no answer writes. */
const HELD = 0xe000;
const HELD_SLOTS = 0xf8ff - HELD + 1;
/** A table's row of dashes: `---|---`, `| :-- | --: |`. */
const DIVIDER = /^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/u;
/** A link's or an image's destination, which may hold balanced parentheses, and its optional title. */
const DESTINATION = String.raw`\((?:[^()\s]|\([^()\s]*\))*(?:\s+(?:"[^"]*"|'[^']*'))?\)`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
