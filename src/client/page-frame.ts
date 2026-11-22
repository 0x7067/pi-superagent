import { GRANT_TTL_MS } from "../protocol.ts";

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
 * app/app.contract).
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
