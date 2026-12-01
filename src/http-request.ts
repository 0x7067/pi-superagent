/** A missing Origin is distinct from an opaque origin (`Origin: null`) or another site's origin. */
export function requestOrigin(request: Request): "absent" | "same" | "foreign" {
  const origin = request.headers.get("Origin");
  if (origin === null) return "absent";
  return origin === new URL(request.url).origin ? "same" : "foreign";
}

export const isWebSocketUpgrade = (request: Request): boolean =>
  request.headers.get("Upgrade")?.toLowerCase() === "websocket";
