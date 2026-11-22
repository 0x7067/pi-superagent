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
 * Whether an embedded page's open frames, drawn from the `kept` grant, are drawn again from the `fresh` one the session
 * has just minted. A frame keeps its grant, and what the person typed into it, while that grant has at least half its
 * life left; then it is drawn again, before it expires and the page's other files stop loading. The fresh grant expires
 * `GRANT_TTL_MS` after the session's clock, so how much later it expires than the kept one says how long ago the kept one
 * was minted, without a clock of the app's own.
 */
export const renewsFrame = (kept: string, fresh: string): boolean => {
  const freshExpiry = grantExpiry(fresh);
  if (freshExpiry === undefined) return false;
  const keptExpiry = grantExpiry(kept);
  return keptExpiry === undefined || freshExpiry - keptExpiry >= GRANT_TTL_MS / 2;
};
