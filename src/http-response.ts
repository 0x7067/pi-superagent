/** The JSON reply selected by a route's public boundary. */
export type JsonReply = (
  body: unknown,
  status: number,
  headers?: Record<string, string>,
) => Response;

export function jsonResponse(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers });
}

/** A reply that must not be cached, even when a caller supplies other headers. */
export function noStoreJson(body: unknown, status = 200, headers?: HeadersInit): Response {
  const privateHeaders = new Headers(headers);
  privateHeaders.set("Cache-Control", "no-store");
  return jsonResponse(body, status, privateHeaders);
}
