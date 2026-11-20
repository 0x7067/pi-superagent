import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationTranscript as Upstream,
  type ConversationView,
  type Cursor,
  type EntryQuery,
  type EntryRecord,
  type Page,
  type TranscriptItem,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  ConversationTranscript,
  TranscriptRanges,
} from "../src/client/vendor/pi-durable/transcript.ts";

type Query = Omit<EntryQuery, "conversationId">;
type EntryPage = Page<EntryRecord, Cursor>;
type Gap = Extract<TranscriptItem, { kind: "gap" }>;
const context = BACKGROUND_CONTEXT;
const PAGE = 2;
const conversationId = 1 as EntryRecord["conversationId"];
const entry = (id: number): EntryRecord => ({
  id: id as EntryRecord["id"],
  conversationId,
  kind: "pi.user",
  model: [],
});
const view = (ids: readonly number[], before?: number): ConversationView => ({
  conversation: { id: conversationId },
  entries: ids.map(entry),
  ...(before === undefined ? {} : { before: before as EntryRecord["id"] }),
  docs: {},
});
const serve = (query: Query, limit: number): EntryPage => {
  const all = Array.from({ length: 12 }, (_, index) => entry(index + 2)).filter(
    ({ id }) => id >= (query.minEntryId ?? 2) && id <= (query.maxEntryId ?? 13),
  );
  if (query.order !== "ascending") all.reverse();
  const items = all.slice(0, limit);
  return { items, ...(all.length > limit ? { next: { after: items.at(-1)!.id } } : {}) };
};
const loaded = async (query: Query, limit: number): Promise<EntryPage> => serve(query, limit);
const shown = (items: readonly TranscriptItem[]) =>
  items.map((item) =>
    item.kind === "entry"
      ? item.entry.id
      : item.kind === "gap"
        ? `gap ${item.after}-${item.upTo}`
        : item.kind,
  );
const gapOf = (items: readonly TranscriptItem[]): Gap => {
  const gap = items.find((item) => item.kind === "gap");
  if (gap === undefined) throw new Error("Fixture has no gap");
  return gap;
};

describe("the vendored conversation transcript", () => {
  it("pages in earlier entries until the start and does not fetch past it", async () => {
    let loads = 0;
    const transcript = new ConversationTranscript(
      async (query, limit) => {
        loads += 1;
        return serve(query, limit);
      },
      { pageSize: PAGE },
    );
    let current = transcript.merge(view([12, 13], 11));
    expect(shown(current.items)).toEqual(["earlier", 12, 13]);
    for (let n = 0; n < 5; n++) current = await transcript.loadEarlier(context);
    expect(shown(current.items)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(await transcript.loadEarlier(context)).toBe(current);
    expect(loads).toBe(5);
  });

  it("reconciles a socket reply synchronously against the same ranges as the published async class", async () => {
    const socket = new TranscriptRanges();
    const published = new Upstream(loaded, { pageSize: PAGE });
    for (const snapshot of [view([2, 3]), view([12, 13], 11), view([5, 6], 4)]) {
      expect(socket.merge(snapshot)).toEqual(published.merge(snapshot));
    }
    const page = (socket: TranscriptRanges, gap: Gap) => {
      const request = socket.gapRequest(gap);
      if (request === undefined) throw new Error("Fixture did not request a page");
      return socket.acceptPage(request, serve(request.query, PAGE));
    };
    let current = socket.current!;
    while (current.items.some((item) => item.kind === "gap")) {
      const target = gapOf(current.items);
      current = page(socket, target);
      expect(current).toEqual(await published.fillGap(target, context));
    }
    expect(socket.resume).toEqual(published.resume);
  });

  it("opens a gap on a disjoint view, shares its running load and fills it in pages", async () => {
    const requests: Query[] = [];
    const transcript = new ConversationTranscript(
      async (query, limit) => {
        requests.push(query);
        return serve(query, limit);
      },
      { pageSize: PAGE },
    );
    transcript.merge(view([2, 3]));
    let current = transcript.merge(view([12, 13], 11));
    expect(shown(current.items)).toEqual([2, 3, "gap 3-12", 12, 13]);
    const gap = gapOf(current.items);
    const first = transcript.fillGap(gap, context);
    expect(transcript.fillGap(gap, context)).toBe(first);
    current = await first;
    expect(requests).toEqual([{ minEntryId: 4, maxEntryId: 11, order: "ascending" }]);
    expect(shown(current.items)).toEqual([2, 3, 4, 5, "gap 5-12", 12, 13]);
    for (let n = 0; n < 3; n++) current = await transcript.fillGap(gapOf(current.items), context);
    expect(shown(current.items)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(requests).toHaveLength(4);
    expect(transcript.resume).toEqual({ from: 14 });
  });

  it("matches the published class while views overlap, a gap shrinks, and more views arrive", async () => {
    const upstream = new Upstream(loaded, { pageSize: PAGE });
    const transcript = new ConversationTranscript(loaded, { pageSize: PAGE });
    const sameMerge = (snapshot: ConversationView) => {
      const actual = transcript.merge(snapshot);
      expect(actual).toEqual(upstream.merge(snapshot));
      return actual;
    };
    sameMerge(view([2, 3]));
    const stale = gapOf(sameMerge(view([12, 13], 11)).items);
    sameMerge(view([12, 13], 11));
    sameMerge(view([5, 6], 4));
    const [vendor, source] = await Promise.all([
      transcript.fillGap(stale, context),
      upstream.fillGap(stale, context),
    ]);
    expect(vendor).toEqual(source);
    expect(shown(vendor.items)).toEqual([2, 3, 4, 5, 6, "gap 6-12", 12, 13]);
    sameMerge(view([16, 17], 15));
    expect(transcript.resume).toEqual(upstream.resume);
  });

  it("keeps the original earlier request bound if a view arrives before its page", async () => {
    const sent = Promise.withResolvers<Query>();
    const page = Promise.withResolvers<EntryPage>();
    const transcript = new ConversationTranscript(
      (query) => {
        sent.resolve(query);
        return page.promise;
      },
      { pageSize: PAGE },
    );
    transcript.merge(view([12, 13], 11));
    const pending = transcript.loadEarlier(context);
    const query = await sent.promise;
    transcript.merge(view([4, 5], 3));
    expect(query).toEqual({ maxEntryId: 11, order: "descending" });
    page.resolve(serve(query, PAGE));
    expect(shown((await pending).items)).toEqual(["earlier", 4, 5, "gap 5-10", 10, 11, 12, 13]);
  });

  it("applies a page to the range it requested when a live view splits the gap in flight", async () => {
    const sent = Promise.withResolvers<Query>();
    const page = Promise.withResolvers<EntryPage>();
    const transcript = new ConversationTranscript((query) => {
      sent.resolve(query);
      return page.promise;
    });
    transcript.merge(view([2, 3]));
    const current = transcript.merge(view([12, 13], 11));
    const pending = transcript.fillGap(gapOf(current.items), context);
    const query = await sent.promise;
    transcript.merge(view([7, 8], 6));
    expect(query).toEqual({ minEntryId: 4, maxEntryId: 11, order: "ascending" });
    page.resolve(serve(query, 50));
    expect(shown((await pending).items)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it("permits a new load after a canceled connection rejects an earlier request", async () => {
    const first = Promise.withResolvers<EntryPage>();
    let count = 0;
    const transcript = new ConversationTranscript(
      async (query, limit) => {
        count += 1;
        return count === 1 ? first.promise : serve(query, limit);
      },
      { pageSize: PAGE },
    );
    transcript.merge(view([12, 13], 11));
    const pending = transcript.loadEarlier(context);
    expect(transcript.loadEarlier(context)).toBe(pending);
    first.reject(new Error("The session is not connected"));
    await expect(pending).rejects.toThrow("The session is not connected");
    expect(shown((await transcript.loadEarlier(context)).items)).toEqual([
      "earlier",
      10,
      11,
      12,
      13,
    ]);
    expect(count).toBe(2);
  });
});
