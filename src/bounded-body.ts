/** Reads at most `limit` bytes of a body; undefined when it holds more, so a large body is refused, never cut. */
export async function boundedBytes(
  request: Request | Response,
  limit: number,
): Promise<Uint8Array | undefined> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return undefined;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Cleanup can fail after the peer disconnects. The size verdict is already final.
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    if (value.byteLength > 0) chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Reads the same bounded body as UTF-8. */
export async function boundedText(
  request: Request | Response,
  limit: number,
): Promise<string | undefined> {
  const bytes = await boundedBytes(request, limit);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}
