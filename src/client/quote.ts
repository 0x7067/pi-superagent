// A reply that quotes an earlier message: the excerpt it carries, and the one marked line that carries it, so the
// transcript draws the quote apart from the person's own words and the agent reads it as words that are not theirs.
// Portable (no React, no Node), so the Exact app shares it, as it shares the rest of this folder.

import { textPrefix } from "../display-text.ts";

/** The message a reply quotes: whose words they are, and the excerpt the reply carries. */
export interface QuotedMessage {
  readonly author: string;
  readonly text: string;
}

/** How a quoted reply marks its quote: a blockquote that names the speaker, first in the person's message. */
export const QUOTE_MARK = "> Quoted from ";

/** An excerpt as one line: a message's line breaks and runs of spaces become single spaces. */
const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A speaker's name as the mark carries it: one line, so the mark and the excerpt stay one paragraph. */
const quoteAuthor = (author: string): string => textPrefix(collapse(author), 40);

/** What a marked quote's line reads, without the person's own words. */
export const quotedReplyLine = (quote: QuotedMessage): string =>
  `${QUOTE_MARK}${quoteAuthor(quote.author)}: ${collapse(quote.text)}`;

/**
 * A person's message with the quote it answers above it: the marked line, a blank line, then their own words. A message
 * with no words of its own, such as an image alone, is the quote line.
 */
export function quotedReply(quote: QuotedMessage, text: string): string {
  const words = text.trim();
  return words === "" ? quotedReplyLine(quote) : `${quotedReplyLine(quote)}\n\n${words}`;
}

/**
 * The quote a person's message opens with, if it opens with one: the first paragraph a reply marks. A paragraph that is
 * not a marked quote is the person's own words, drawn as they wrote it.
 */
export function parseQuotedReply(paragraph: string): QuotedMessage | undefined {
  const line = collapse(paragraph);
  if (!line.startsWith(QUOTE_MARK)) return undefined;
  const rest = line.slice(QUOTE_MARK.length);
  const colon = rest.indexOf(": ");
  if (colon <= 0) return undefined;
  const author = rest.slice(0, colon).trim();
  const text = rest.slice(colon + 2).trim();
  return author === "" || text === "" ? undefined : { author, text };
}
