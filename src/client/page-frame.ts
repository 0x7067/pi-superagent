import { type ClientCommand, GRANT_TTL_MS, type LibraryItemSummary } from "../protocol.ts";

/**
 * The expiry, in epoch milliseconds, of a page grant path such as `/api/p/<workspace>/<item>.<expiry>.<signature>/`
 * (src/pages.ts, `signGrant`), or `undefined` for anything else.
 */
export const grantExpiry = (grant: string): number | undefined => {
  const segments = grant.split("/").filter((part) => part !== "");
  const parts = (segments[segments.length - 1] ?? "").split(".");
  if (parts.length !== 3 || !/^\d+$/u.test(parts[1]!)) return undefined;
  return Number(parts[1]);
};

/**
 * What an open frame of an embedded page compares when the session has minted `grant`, the newest one for its revision:
 * `expires`, which a frame drawn from `grant` keeps (0 when unreadable), and `renews`, the expiry at or before which a
 * frame's kept grant is replaced by `grant` (-1 when `grant` is unreadable, so nothing is). Each frame compares the grant
 * it was drawn from, not the first one the app was given, since a frame drawn later took a later grant (EmbedFrame in
 * app/screens/chat.contract).
 */
export const frameGrant = (
  grant: string,
): { readonly expires: number; readonly renews: number } => {
  const expires = grantExpiry(grant);
  return expires === undefined
    ? { expires: 0, renews: -1 }
    : { expires, renews: expires - GRANT_TTL_MS / 2 };
};

/**
 * Whether an open frame drawn from the `kept` grant is drawn again from the `fresh` one the session has just minted. A
 * frame keeps its grant, and what the person typed into it, while that grant has at least half its life left; then it
 * is drawn again, before it expires and the page's other files stop loading. The fresh grant expires `GRANT_TTL_MS`
 * after the session's clock, so how much later it expires than the kept one says how long ago the kept one was minted,
 * without a clock of the app's own.
 */
export const renewsFrame = (kept: string, fresh: string): boolean =>
  frameGrant(kept).expires <= frameGrant(fresh).renews;

/**
 * The grant an open frame drawn from `drawn` draws from now, given every grant of its revision the app was given, oldest
 * first. The frame keeps its grant while that grant has half its life left; then it steps to the first grant minted
 * after that point, which holds in turn until it runs low itself. Each frame so renews on its own grant's clock, and a
 * reconnect between renewals leaves it loaded, with what the person typed, whatever grants other frames were drawn from.
 */
export const frameSource = (grants: readonly string[], drawn: string): string => {
  const newest = grants.at(-1);
  if (newest === undefined) return drawn;
  let current = drawn;
  let from = 0;
  // Grants come in the order they were minted, so each step searches on from the last. Each expires at least half a
  // grant's life later than the one before, and the newest grant always qualifies.
  while (renewsFrame(current, newest)) {
    const due = frameGrant(current).expires;
    let at = from;
    while (at < grants.length && frameGrant(grants[at]!).renews < due) at += 1;
    if (at === grants.length) return current;
    current = grants[at]!;
    from = at + 1;
  }
  return current;
};

type Page = Pick<LibraryItemSummary, "id" | "kind" | "embed" | "version">;
type GrantRequest = Extract<ClientCommand, { readonly type: "library.grant" }>;
type FramePresentation = {
  readonly frame: string;
  readonly frameSteps: { readonly drawn: string; readonly src: string }[];
};
type Revision = {
  request: { readonly pending: string } | "settled" | undefined;
  grants: readonly string[];
  presentation: FramePresentation;
};

const frameKey = (item: Page): string | undefined =>
  item.kind === "page" && item.embed === true ? `${item.id}@${item.version}` : undefined;

const emptyFrame = (): FramePresentation => ({ frame: "", frameSteps: [] });

/** Holds each published revision's grants and remembers what the current socket has asked for. */
export class PageFrames {
  readonly #origin: string;
  readonly #revisions = new Map<string, Revision>();
  readonly #pending = new Map<string, Revision>();

  constructor(origin: string) {
    this.#origin = origin;
  }

  resetConnection(): void {
    this.#pending.clear();
    for (const revision of this.#revisions.values()) revision.request = undefined;
  }

  /** Requests one fresh grant per embedded revision on each connection. Retired revisions forget their grants. */
  requests(library: readonly Page[]): readonly GrantRequest[] {
    const wanted = new Set<string>();
    const commands: GrantRequest[] = [];
    for (const item of library) {
      const key = frameKey(item);
      if (key === undefined) continue;
      wanted.add(key);
      let revision = this.#revisions.get(key);
      if (revision === undefined) {
        revision = { request: undefined, grants: [], presentation: emptyFrame() };
        this.#revisions.set(key, revision);
      }
      if (revision.request !== undefined) continue;
      const requestId = crypto.randomUUID();
      revision.request = { pending: requestId };
      this.#pending.set(requestId, revision);
      commands.push({ type: "library.grant", requestId, itemId: item.id });
    }
    for (const [key, revision] of this.#revisions) {
      if (wanted.has(key)) continue;
      if (typeof revision.request === "object") this.#pending.delete(revision.request.pending);
      this.#revisions.delete(key);
    }
    return commands;
  }

  accept(requestId: string, grant: string | undefined): void {
    const revision = this.#pending.get(requestId);
    if (revision === undefined) return;
    this.#pending.delete(requestId);
    revision.request = "settled";
    if (grant === undefined || revision.grants.includes(grant)) return;
    const grants = [...revision.grants, grant];
    revision.grants = grants;
    revision.presentation = {
      frame: `${this.#origin}${grant}`,
      frameSteps: grants.map((drawn) => ({
        drawn: `${this.#origin}${drawn}`,
        src: `${this.#origin}${frameSource(grants, drawn)}`,
      })),
    };
  }

  presentation(item: Page): FramePresentation {
    const key = frameKey(item);
    return (key === undefined ? undefined : this.#revisions.get(key)?.presentation) ?? emptyFrame();
  }
}
