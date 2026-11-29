import { describe, expect, it } from "vitest";
import {
  frameGrant,
  frameSource,
  grantExpiry,
  PageFrames,
  renewsFrame,
} from "../src/client/page-frame.ts";
import { GRANT_TTL_MS } from "../src/protocol.ts";

const HOUR = 60 * 60 * 1000;
/** A grant the session minted at `at`, as `library.grant` answers it. */
const minted = (at: number): string => `/api/p/repo/p50.${at + GRANT_TTL_MS}.c2lnbmF0dXJl/`;

describe("an embedded page's frame across reconnects", () => {
  it("reads a grant's expiry from its path, in any workspace", () => {
    expect(grantExpiry("/api/p/repo/p50.1700043200000.abc_-/")).toBe(1_700_043_200_000);
    expect(grantExpiry("/api/p/w_1a2b/p7.42.sig/")).toBe(42);
    for (const other of [
      "",
      "/api/pages/p50",
      "/api/p/repo/sharetokenwithoutdots/",
      "/api/p/repo/p50.soon.sig/",
    ])
      expect(grantExpiry(other)).toBeUndefined();
  });

  it("keeps a grant with half its life or more left, and draws again from the fresh one after that", () => {
    const at = 1_700_000_000_000;
    // Reconnected minutes or hours later: the frame stays, with what the person typed.
    expect(renewsFrame(minted(at), minted(at + 60_000))).toBe(false);
    expect(renewsFrame(minted(at), minted(at + 5 * HOUR))).toBe(false);
    // Half its life gone, or expired: drawn again before its page's files stop loading.
    expect(renewsFrame(minted(at), minted(at + GRANT_TTL_MS / 2))).toBe(true);
    expect(renewsFrame(minted(at), minted(at + 13 * HOUR))).toBe(true);
  });

  it("draws from a fresh grant over one it cannot read, and never from one it cannot read", () => {
    expect(renewsFrame("", minted(0))).toBe(true);
    expect(renewsFrame(minted(0), "/api/pages/p50")).toBe(false);
  });

  it("gives an open frame the expiry it keeps and the one at which it is drawn again", () => {
    const at = 1_700_000_000_000;
    expect(frameGrant(minted(at))).toEqual({
      expires: at + GRANT_TTL_MS,
      renews: at + GRANT_TTL_MS / 2,
    });
    expect(frameGrant("/api/pages/p50")).toEqual({ expires: 0, renews: -1 });
  });

  it("renews each open frame on its own grant's clock, from the grant minted when its own ran low", () => {
    const at = 1_700_000_000_000;
    const g = (hours: number): string => minted(at + hours * HOUR);
    // The app was given grants at hours 0, 5, 8, 11.5 and 14.5; a frame was drawn at hour 5.
    const upTo = (hours: number): string[] =>
      [0, 5, 8, 11.5, 14.5].filter((h) => h <= hours).map(g);
    expect(frameSource(upTo(8), g(5))).toBe(g(5));
    // At 11.5 its own grant has run low: it draws from the grant minted then, not the one from hour 8.
    expect(frameSource(upTo(11.5), g(5))).toBe(g(11.5));
    // At 14.5 that grant still has half its life: the frame stays loaded.
    expect(frameSource(upTo(14.5), g(5))).toBe(g(11.5));
    // A frame drawn at hour 0 renewed at hour 8, kept that grant at 11.5, and renews again at 14.5.
    expect(frameSource(upTo(11.5), g(0))).toBe(g(8));
    expect(frameSource(upTo(14.5), g(0))).toBe(g(14.5));
    // A grant it cannot read, or no grants, leave the frame as drawn.
    expect(frameSource([], g(5))).toBe(g(5));
    expect(frameSource([...upTo(5), "/api/pages/p50"], g(0))).toBe(g(0));
  });
});

describe("the session's embedded page grants", () => {
  const origin = "https://workspace.example";
  const page = { id: "p50", kind: "page", embed: true, version: 1 } as const;

  it("asks once per connection, keeping the open frame until its renewal is due", () => {
    const frames = new PageFrames(origin);
    const first = frames.requests([page]);
    expect(first).toEqual([
      { type: "library.grant", itemId: page.id, requestId: expect.any(String) },
    ]);
    expect(frames.requests([page])).toEqual([]);
    const mintedFirst = minted(0);
    frames.accept(first[0]!.requestId, mintedFirst);
    expect(frames.presentation(page).frame).toBe(origin + mintedFirst);

    frames.resetConnection();
    const next = frames.requests([page]);
    expect(next).toHaveLength(1);
    const mintedNext = minted(HOUR);
    expect(frames.presentation(page).frame).toBe(origin + mintedFirst);
    frames.accept(next[0]!.requestId, mintedNext);
    expect(frames.presentation(page)).toEqual({
      frame: origin + mintedNext,
      frameSteps: [
        { drawn: origin + mintedFirst, src: origin + mintedFirst },
        { drawn: origin + mintedNext, src: origin + mintedNext },
      ],
    });
  });

  it("ignores old socket replies and replies for revisions the Library retired", () => {
    const frames = new PageFrames(origin);
    const [closed] = frames.requests([page]);
    frames.resetConnection();
    const [retired] = frames.requests([page]);
    const replacement = { ...page, version: 2 };
    const [pending] = frames.requests([replacement]);
    frames.accept(closed!.requestId, minted(0));
    frames.accept(retired!.requestId, minted(HOUR));
    expect(frames.presentation(page).frame).toBe("");
    expect(frames.presentation(replacement).frame).toBe("");

    frames.accept(pending!.requestId, minted(2 * HOUR));
    expect(frames.presentation(replacement).frame).toBe(origin + minted(2 * HOUR));
    expect(frames.requests([])).toEqual([]);
    expect(frames.presentation(replacement).frame).toBe("");
    expect(frames.requests([page])).toHaveLength(1);
  });
});
