import type {
  ConversationView,
  EntryId,
  EntryRecord,
  TranscriptItem,
  TranscriptView,
} from "@earendil-works/pi-durable";

// What a client holds of one conversation: every entry it received or fetched, and the ranges between them it lacks.
// pi-durable's ConversationTranscript does this too, but only its barrel exports it, and the barrel reaches Node-only
// modules the Exact app cannot load (a deep import is closed by the package's `exports` map). This is the same model
// without promises, so the socket handler that receives a page can apply it at once: the caller sends the request
// `earlierRequest()` or `gapRequest()` names, then hands the page that answers to `addEarlier()` or `addGap()`.
// test/transcript-window.test.ts runs it against ConversationTranscript.

export type TranscriptGap = Extract<TranscriptItem, { readonly kind: "gap" }>;

/** A page of entries, as `conversation.entries` answers; `next` is set while more follow in the query's order. */
export type EntryPage = { readonly items: readonly EntryRecord[]; readonly next?: unknown };

/** The `conversation.entries` command's range, with inclusive entry ID bounds. */
export type EntryRequest = {
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly order: "ascending" | "descending";
};

const entryId = (value: number): EntryId => value as EntryId;
const gapOf = (after: number, upTo: number): TranscriptGap =>
  Object.freeze({ kind: "gap", after: entryId(after), upTo: entryId(upTo) });
const EARLIER: TranscriptItem = Object.freeze({ kind: "earlier" });
type Held = Extract<TranscriptItem, { readonly kind: "entry" }>;

export class TranscriptWindow {
  /** Every entry held, in ID order. */
  #entries: Held[] = [];
  readonly #ids = new Set<number>();
  /** Gaps in ID order. */
  #gaps: TranscriptGap[] = [];
  #started = false;
  /** Exclusive lower bound of the known range; `-Infinity` once the transcript's start is known. */
  #low = Number.NEGATIVE_INFINITY;
  /** Inclusive upper bound of the known range: the newest entry, or a later empty window's `before`. */
  #tail = Number.NEGATIVE_INFINITY;
  #items: readonly TranscriptItem[] = [];
  #last: ConversationView | undefined;

  get gaps(): readonly TranscriptGap[] {
    return this.#gaps;
  }

  /** Take one value of the view: its window's entries join the transcript. */
  merge(view: ConversationView): TranscriptView {
    this.#last = view;
    const { entries, before } = view;
    const hi = entries.at(-1)?.id ?? before ?? Number.NEGATIVE_INFINITY;
    this.#cover(before ?? Number.NEGATIVE_INFINITY, hi, entries);
    return this.#result(view);
  }

  /** What loads the page before the oldest entry held; undefined when the transcript's start is known. */
  earlierRequest(): EntryRequest | undefined {
    return this.#low === Number.NEGATIVE_INFINITY
      ? undefined
      : { maxEntryId: this.#low, order: "descending" };
  }

  /**
   * Take the page `earlierRequest()` asked for (newest first). Pass that request: the page continues from the bound it
   * asked at, which a merge may have lowered since. Without it, the bound held now is used.
   */
  addEarlier(page: EntryPage, request?: EntryRequest): TranscriptView | undefined {
    const view = this.#last;
    const low = request?.maxEntryId ?? this.#low;
    if (view === undefined || low === Number.NEGATIVE_INFINITY) return undefined;
    const items = [...page.items].reverse();
    const oldest = items[0];
    // No next page, or an empty one: the transcript starts here.
    if (page.next === undefined || oldest === undefined)
      this.#cover(Number.NEGATIVE_INFINITY, low, items);
    else this.#cover(oldest.id - 1, low, items);
    return this.#result(view);
  }

  /** The gap that `gap` is now (it shrinks as pages arrive), and what loads its next page; undefined when it is gone. */
  gapRequest(gap: TranscriptGap): { gap: TranscriptGap; request: EntryRequest } | undefined {
    const current = this.#currentGap(gap);
    return current === undefined
      ? undefined
      : {
          gap: current,
          request: {
            minEntryId: current.after + 1,
            maxEntryId: current.upTo - 1,
            order: "ascending",
          },
        };
  }

  /** Take the page that `gapRequest(gap)` asked for (oldest first). */
  addGap(gap: TranscriptGap, page: EntryPage): TranscriptView | undefined {
    const view = this.#last;
    const current = this.#currentGap(gap);
    if (view === undefined || current === undefined) return undefined;
    const newest = page.items.at(-1);
    // No next page, or an empty one: nothing else is missing.
    if (page.next === undefined || newest === undefined)
      this.#cover(current.after, current.upTo - 1, page.items);
    else this.#cover(current.after, newest.id, page.items);
    return this.#result(view);
  }

  /** `gap` itself, or else the first gap that overlaps it (one that shrank or split since it was shown). */
  #currentGap(gap: TranscriptGap): TranscriptGap | undefined {
    return (
      this.#gaps.find((each) => each.after === gap.after && each.upTo === gap.upTo) ??
      this.#gaps.find((each) => each.after < gap.upTo && gap.after < each.upTo)
    );
  }

  /** Record that every entry with an ID in (`lo`, `hi`] is known, `added` being those entries in ID order. */
  #cover(lo: number, hi: number, added: readonly EntryRecord[]): void {
    const fresh = added.filter((entry) => !this.#ids.has(entry.id));
    for (const entry of fresh) this.#ids.add(entry.id);
    const held = this.#entries;
    const items: Held[] = fresh.map((entry) => ({ kind: "entry", entry }));
    const first = fresh[0];
    const last = held.at(-1);
    const appended = first === undefined || last === undefined || first.id > last.entry.id;
    if (items.length > 0) this.#entries = appended ? held.concat(items) : mergeById(held, items);

    if (!this.#started || (held.length === 0 && this.#gaps.length === 0 && lo >= this.#tail)) {
      // The first range, or one after an empty transcript: it is all the client knows.
      this.#started = true;
      this.#low = lo;
      this.#tail = Math.max(this.#tail, hi);
    } else if (lo > this.#tail) {
      // Past the newest known ID: what lies between is missing.
      const upTo = added[0]?.id ?? lo + 1;
      this.#gaps = [...this.#gaps, gapOf(this.#tail, upTo)];
      this.#tail = hi;
    } else if (hi !== Number.NEGATIVE_INFINITY && hi < this.#low) {
      // Below the oldest known ID: what lies between is missing.
      const upTo = held.find((item) => item.entry.id > hi)?.entry.id ?? this.#low + 1;
      this.#gaps = [gapOf(hi, upTo), ...this.#gaps];
      this.#low = lo;
    } else {
      this.#gaps = this.#subtract(lo, hi);
      if (lo < this.#low) this.#low = lo;
      if (hi > this.#tail) this.#tail = hi;
    }
    this.#items = this.#build();
  }

  /** The gaps without (`lo`, `hi`]. */
  #subtract(lo: number, hi: number): TranscriptGap[] {
    if (hi <= lo) return this.#gaps;
    const gaps: TranscriptGap[] = [];
    for (const gap of this.#gaps) {
      // Missing: IDs in (after, upTo); known now: IDs in (lo, hi].
      if (hi <= gap.after || lo + 1 >= gap.upTo) {
        gaps.push(gap);
        continue;
      }
      if (lo > gap.after) {
        const firstKnown = this.#entries.find((item) => item.entry.id > lo)?.entry.id ?? lo + 1;
        gaps.push(gapOf(gap.after, Math.min(gap.upTo, firstKnown)));
      }
      if (hi + 1 < gap.upTo) gaps.push(gapOf(hi, gap.upTo));
    }
    return gaps;
  }

  /** Items in ID order: "earlier" until the start is known, then entries with each gap before the entry after it. */
  #build(): TranscriptItem[] {
    const items: TranscriptItem[] = this.#low === Number.NEGATIVE_INFINITY ? [] : [EARLIER];
    let next = 0;
    for (const item of this.#entries) {
      for (let gap = this.#gaps[next]; gap !== undefined && gap.after < item.entry.id;) {
        items.push(gap);
        gap = this.#gaps[++next];
      }
      items.push(item);
    }
    while (next < this.#gaps.length) items.push(this.#gaps[next++]!);
    return items;
  }

  #result(view: ConversationView): TranscriptView {
    return { conversation: view.conversation, docs: view.docs, items: this.#items };
  }
}

/** Two ID-ordered item lists merged in one pass. */
const mergeById = (left: readonly Held[], right: readonly Held[]): Held[] => {
  const merged: Held[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    merged.push(left[i]!.entry.id < right[j]!.entry.id ? left[i++]! : right[j++]!);
  }
  while (i < left.length) merged.push(left[i++]!);
  while (j < right.length) merged.push(right[j++]!);
  return merged;
};
