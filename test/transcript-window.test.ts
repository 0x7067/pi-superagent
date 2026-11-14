import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationTranscript,
  type ConversationView,
  type EntryRecord,
  type TranscriptItem,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  TranscriptWindow,
  type EntryPage,
  type EntryRequest,
} from "../src/client/transcript-window.ts";

const PAGE = 2;
const entry = (id: number): EntryRecord =>
  ({ id, conversationId: 1, kind: "pi.user", model: [] }) as unknown as EntryRecord;
const stored = Array.from({ length: 12 }, (_, index) => entry(index + 2));
const view = (ids: readonly number[], before?: number): ConversationView =>
  ({
    conversation: { id: 1 },
    entries: ids.map(entry),
    ...(before === undefined ? {} : { before }),
    docs: {},
  }) as unknown as ConversationView;

/** The page a server answers for a range: at most PAGE entries in the query's order, `next` while more remain. */
const serve = (request: EntryRequest): EntryPage => {
  const inRange = stored.filter(
    (each) =>
      (request.minEntryId === undefined || each.id >= request.minEntryId) &&
      (request.maxEntryId === undefined || each.id <= request.maxEntryId),
  );
  const ordered = request.order === "ascending" ? inRange : [...inRange].reverse();
  const items = ordered.slice(0, PAGE);
  return ordered.length > PAGE ? { items, next: { after: items.at(-1)?.id } } : { items };
};

const shown = (items: readonly TranscriptItem[]) =>
  items.map((item) =>
    item.kind === "entry"
      ? item.entry.id
      : item.kind === "gap"
        ? `gap ${item.after}-${item.upTo}`
        : item.kind,
  );

describe("TranscriptWindow", () => {
  it("pages in earlier entries until the transcript's start", () => {
    const window = new TranscriptWindow();
    expect(shown(window.merge(view([12, 13], 11)).items)).toEqual(["earlier", 12, 13]);
    const seen: unknown[] = [];
    for (let request = window.earlierRequest(); request !== undefined;) {
      const next = window.addEarlier(serve(request));
      seen.push(shown(next?.items ?? []));
      request = window.earlierRequest();
    }
    expect(seen.at(-1)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(seen.length).toBe(5);
  });

  it("opens a gap where a new window does not continue the transcript, and fills it", () => {
    const window = new TranscriptWindow();
    window.merge(view([2, 3]));
    const after = window.merge(view([12, 13], 11));
    expect(shown(after.items)).toEqual([2, 3, "gap 3-12", 12, 13]);
    const gap = window.gaps[0]!;
    const first = window.gapRequest(gap);
    expect(first?.request).toEqual({ minEntryId: 4, maxEntryId: 11, order: "ascending" });
    expect(shown(window.addGap(first!.gap, serve(first!.request))?.items ?? [])).toEqual([
      2,
      3,
      4,
      5,
      "gap 5-12",
      12,
      13,
    ]);
    for (let next = window.gaps[0]; next !== undefined; next = window.gaps[0]) {
      const step = window.gapRequest(next)!;
      window.addGap(step.gap, serve(step.request));
    }
    expect(shown(window.merge(view([12, 13], 11)).items)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
    ]);
    expect(window.gaps).toEqual([]);
  });

  it("answers as pi-durable's ConversationTranscript does", async () => {
    const real = new ConversationTranscript(
      async (query) => {
        const { minEntryId, maxEntryId, order } = query;
        return serve({
          ...(minEntryId === undefined ? {} : { minEntryId }),
          ...(maxEntryId === undefined ? {} : { maxEntryId }),
          order: order ?? "descending",
        }) as never;
      },
      { pageSize: PAGE },
    );
    const mine = new TranscriptWindow();
    const same = (actual: TranscriptView, expected: TranscriptView) =>
      expect(shown(actual.items)).toEqual(shown(expected.items));

    same(mine.merge(view([2, 3])), real.merge(view([2, 3])));
    same(mine.merge(view([12, 13], 11)), real.merge(view([12, 13], 11)));
    while (mine.gaps.length > 0) {
      const gap = mine.gaps[0]!;
      const step = mine.gapRequest(gap)!;
      same(
        mine.addGap(step.gap, serve(step.request))!,
        await real.fillGap(gap, BACKGROUND_CONTEXT),
      );
    }
    same(mine.merge(view([16, 17], 15)), real.merge(view([16, 17], 15)));
    expect(mine.gaps.length).toBe(1);
  });

  it("has nothing to load before a transcript that starts in its window", () => {
    const window = new TranscriptWindow();
    window.merge(view([2, 3]));
    expect(window.earlierRequest()).toBeUndefined();
    expect(window.gaps).toEqual([]);
  });
  describe("against ConversationTranscript, after a merge changed the transcript", () => {
    const pair = () => {
      const real = new ConversationTranscript(
        async (query) => {
          const { minEntryId, maxEntryId, order } = query;
          return serve({
            ...(minEntryId === undefined ? {} : { minEntryId }),
            ...(maxEntryId === undefined ? {} : { maxEntryId }),
            order: order ?? "descending",
          }) as never;
        },
        { pageSize: PAGE },
      );
      return { real, mine: new TranscriptWindow() };
    };

    it("fills a gap that a merge shrank since it was shown, as fillGap does", async () => {
      const { real, mine } = pair();
      for (const each of [view([2, 3]), view([12, 13], 11)]) {
        mine.merge(each);
        real.merge(each);
      }
      const stale = mine.gaps[0]!;
      const shrink = view([5, 6], 4);
      mine.merge(shrink);
      real.merge(shrink);
      const step = mine.gapRequest(stale)!;
      const viaReal = await real.fillGap(stale, BACKGROUND_CONTEXT);
      const viaMine = mine.addGap(stale, serve(step.request));
      expect(shown(viaMine?.items ?? [])).toEqual(shown(viaReal.items));
    });

    it("pages earlier entries by the bound requested, not the one held at the response", async () => {
      const { real, mine } = pair();
      const first = view([12, 13], 11);
      mine.merge(first);
      real.merge(first);
      const request = mine.earlierRequest()!;
      const loading = real.loadEarlier(BACKGROUND_CONTEXT);
      const lower = view([4, 5], 3);
      mine.merge(lower);
      real.merge(lower);
      const viaReal = await loading;
      const viaMine = mine.addEarlier(serve(request), request);
      expect(shown(viaMine?.items ?? [])).toEqual(shown(viaReal.items));
    });
  });
});
