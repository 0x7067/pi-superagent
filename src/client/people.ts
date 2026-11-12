/** Who wrote a user message: the server prefixes the text with `[Name]` and a line break. */
const AUTHOR_PREFIX = /^\[([^[\]\n]+)\]\n/;

export function splitAuthor(text: string): { readonly author?: string; readonly text: string } {
  const match = AUTHOR_PREFIX.exec(text);
  if (match === null) return { text };
  return { author: match[1], text: text.slice(match[0].length) };
}

/** Eight line colours, none of them gold or the calm blue. The stylesheet owns the values. */
export const PERSON_COLOURS = 8;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** A name always lands on the same colour, whatever its case or surrounding spaces. */
export function personColour(name: string): number {
  let hash = FNV_OFFSET;
  for (const character of name.trim().toLowerCase()) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), FNV_PRIME) >>> 0;
  }
  return hash % PERSON_COLOURS;
}

/** Up to two letters for the mark: the first letters of the first two words, or the first two letters. */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/u)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "?";
  const letters =
    words.length > 1 ? [words[0], words[1]].map((word) => [...word][0]) : [...words[0]].slice(0, 2);
  return letters.join("").toLocaleUpperCase();
}

/** The same person under a different case is one person. */
export const sameName = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();
