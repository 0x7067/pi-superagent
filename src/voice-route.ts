import { IDENTITY_HEADER } from "./auth.ts";
import { normalizeUsername } from "./identity.ts";
import {
  MAX_REQUEST_ID_CHARACTERS,
  MAX_VOICE_BYTES,
  VOICE_REFUSALS,
  voiceType,
} from "./protocol.ts";
import type { RecordedNote, VoiceNoteResult } from "./voice.ts";

/** The session a voice note is for: the one call of it the route makes. */
export type VoiceNoteSession = {
  voiceNote(conversationId: number, note: RecordedNote): Promise<VoiceNoteResult>;
};

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

/**
 * `POST /api/voice-notes?conversationId=<id>&requestId=<id>&durationMs=<ms>&username=<name>`, the recording as the
 * body with its media type. The request has passed sign-in; its verified identity binds the message as a typed
 * prompt's does. What is wrong with it is refused before it costs a transcription, in the words the app shows.
 */
export async function voiceNoteRoute(
  request: Request,
  session: VoiceNoteSession,
  fallbackName: string,
): Promise<Response> {
  if (request.method !== "POST")
    return reply({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
  const url = new URL(request.url);
  const conversationId = Number(url.searchParams.get("conversationId"));
  const requestId = url.searchParams.get("requestId") ?? "";
  const durationMs = Number(url.searchParams.get("durationMs"));
  if (!Number.isSafeInteger(conversationId) || conversationId < 1)
    return reply({ ok: false, error: "conversationId must be a positive integer" }, 400);
  // The host's own request ids all contain a colon, so a person's can never take one over.
  if (requestId === "" || requestId.length > MAX_REQUEST_ID_CHARACTERS || requestId.includes(":"))
    return reply({ ok: false, error: "requestId must be a short id without a colon" }, 400);
  const type = voiceType(request.headers.get("Content-Type"));
  if (type === undefined) return reply({ ok: false, error: VOICE_REFUSALS.type }, 415);
  // A declared length over the bound is refused unread; one that lies is cut off at the bound as it is read.
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_VOICE_BYTES)
    return reply({ ok: false, error: VOICE_REFUSALS.size }, 413);
  const audio = await readBounded(request, MAX_VOICE_BYTES);
  if (audio === undefined) return reply({ ok: false, error: VOICE_REFUSALS.size }, 413);
  const identity = request.headers.get(IDENTITY_HEADER);
  const author = normalizeUsername(url.searchParams.get("username") ?? "") || fallbackName;
  const result = await session.voiceNote(conversationId, {
    requestId,
    author,
    ...(identity === null || identity === "" ? {} : { identity }),
    audio,
    type,
    durationMs: Number.isFinite(durationMs) ? durationMs : -1,
  });
  return reply(result, result.ok ? 200 : 422);
}

/** The body's bytes, or `undefined` once they pass `limit`. */
async function readBounded(request: Request, limit: number): Promise<Uint8Array | undefined> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}
