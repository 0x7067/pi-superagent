/** A person's stable look and the author prefix the server puts on user messages. */

const AUTHOR_PREFIX = /^\[([^[\]\n]+)\]\n/;

export interface Authored {
  readonly author?: string;
  readonly text: string;
}

/** "[Alice]\nhi" becomes author Alice and text "hi"; text without the prefix is returned unchanged. */
export function splitAuthor(text: string): Authored {
  const match = AUTHOR_PREFIX.exec(text);
  if (match === null) return { text };
  return { author: match[1], text: text.slice(match[0].length) };
}

export interface PersonIdentity {
  /** An OKLCH hue in degrees, never in the gold range that belongs to what waits for a person. */
  readonly hue: number;
  /** A 3 by 3 mosaic, row by row, mirrored left to right. */
  readonly cells: readonly boolean[];
}

const GOLD_FROM = 30;
const GOLD_TO = 125;
const HUE_SPAN = 360 - (GOLD_TO - GOLD_FROM);

const hash = (name: string): number => {
  let value = 2166136261;
  for (const character of name.trim().toLowerCase()) {
    value ^= character.codePointAt(0) ?? 0;
    value = Math.imul(value, 16777619) >>> 0;
  }
  return value;
};

/** The same name always gives the same hue and mosaic; case and outer spaces do not matter. */
export function personIdentity(name: string): PersonIdentity {
  const value = hash(name);
  const hue = (GOLD_TO + (value % HUE_SPAN)) % 360;
  const bits = value >>> 9;
  const cells: boolean[] = [];
  for (let row = 0; row < 3; row += 1) {
    const left = ((bits >> (row * 2)) & 1) === 1;
    const middle = ((bits >> (row * 2 + 1)) & 1) === 1;
    cells.push(left, middle, left);
  }
  // A mosaic with its centre column empty or nothing set carries no identity; keep the middle of the top row set.
  if (!cells.some(Boolean)) cells[4] = true;
  return { hue, cells };
}
