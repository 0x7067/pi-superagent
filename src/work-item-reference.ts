type ItemReference = { readonly title: string; readonly handle?: string };

/** Keep issue numbers and chat keys available for exact references, including keys not assigned yet. */
const isItemKey = (ref: string): boolean => /^(?:c)?[0-9]+$/.test(ref);

/** The little words a handle leaves out: articles, prepositions and pronouns nobody says an item by. */
const HANDLE_LITTLE_WORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "he",
  "her",
  "here",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "no",
  "not",
  "of",
  "on",
  "one",
  "or",
  "our",
  "please",
  "she",
  "should",
  "so",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "up",
  "us",
  "was",
  "we",
  "were",
  "when",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

/** The most words a handle holds; a title with fewer gives what it has. */
const HANDLE_WORDS = 4;

/**
 * What a title is made of, as a handle writes it: lower case ASCII, one word per run of letters and digits, so
 * "session-naming" is two words and "café" is one.
 */
const handleWordsIn = (title: string): string[] =>
  title
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/**
 * The words a handle is built from: the title's own, in order, without the little words and at most `HANDLE_WORDS` of
 * them. A title of little words alone keeps them rather than giving no handle at all.
 */
export const handleWords = (title: string): string[] => {
  const words = handleWordsIn(title);
  const kept = words.filter((word) => !HANDLE_LITTLE_WORDS.has(word));
  return (kept.length === 0 ? words : kept).slice(0, HANDLE_WORDS);
};

/**
 * The handle a title gives, unique among `taken`: two to four words joined by hyphens, and a short numeric suffix when
 * those words are already an item's own. `undefined` when the title holds no word a handle can, as one written in
 * another script: such an item keeps its key alone, which is what a person says anyway.
 */
export const handleFrom = (title: string, taken: ReadonlySet<string>): string | undefined => {
  const words = handleWords(title);
  if (words.length === 0) return undefined;
  const base = words.join("-");
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    if (!isItemKey(candidate) && !taken.has(candidate)) return candidate;
  }
};

/** The words an item answers to: its title's, and its handle's. */
const answerWords = (item: ItemReference): string[] => [
  ...handleWordsIn(item.title),
  ...(item.handle ?? "").split("-").filter((word) => word !== ""),
];

/** What a reference to a work item names. */
export type ItemLookup<Item> =
  | { readonly kind: "item"; readonly item: Item }
  | { readonly kind: "none" }
  | { readonly kind: "many"; readonly items: readonly Item[] };

/**
 * The item `ref` names: its key (`7`, `#7`, `c2`), its handle, or the words of its title, as a person says them —
 * "the new chat button one" reaches the item whose title or handle carries those words. A reference two items answer is
 * not a guess: the caller is told which they are, and says which one they mean.
 */
export const findItemReference = <Item extends ItemReference>(
  items: readonly Item[],
  ref: string,
  keyOf: (item: Item) => string,
): ItemLookup<Item> => {
  const handle = ref.trim().toLowerCase();
  const key = handle.replace(/^#/, "");
  const exact = items.find((item) => keyOf(item) === key);
  if (exact !== undefined) return { kind: "item", item: exact };
  if (isItemKey(key)) return { kind: "none" };
  const named = items.filter((item) => item.handle !== undefined && item.handle === handle);
  if (named.length === 1) return { kind: "item", item: named[0]! };
  const words = handleWordsIn(ref).filter((word) => !HANDLE_LITTLE_WORDS.has(word));
  if (words.length === 0) return { kind: "none" };
  const matches = items.filter((item) => {
    const own = answerWords(item);
    return words.every((word) => own.some((mine) => mine.startsWith(word)));
  });
  if (matches.length === 1) return { kind: "item", item: matches[0]! };
  return matches.length === 0 ? { kind: "none" } : { kind: "many", items: matches };
};
