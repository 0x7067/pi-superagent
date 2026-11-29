// Voice notes: a recording the Worker transcribes into the person's message.
//   POST /api/voice-notes?conversationId=&requestId=&durationMs=&username=  a voice note, as the Worker takes one: the
//        transcript of every voice note is VOICE_TRANSCRIPT, and the person's message carrying it, marked as a voice note,
//        reaches the conversation on the workspace's sockets. POST /test/mode {"voice": "unavailable"} refuses it as the Worker
//        does without its AI binding.
//   GET /test/voice/<type>                            200 only when the last voice note was sent as that media type with
//                                                     a body, under a request id.
//   POST /test/voice/refuse                         finishes the upload held by the held-refusal mode.
import { json, mode, received, workspaceSockets, type Feature } from "../core.ts";
import { append } from "../entries.ts";

/** What every voice note says, as the stand-in for Workers AI's transcriber hears it. */
const VOICE_TRANSCRIPT = "Remind me to call Ana at five.";
/** The last voice note the app sent: its media type, size and request id. */
let lastVoice = { type: "", bytes: 0, requestId: "" };
const noteCounts = new Map<string, number>();
const unavailable = () =>
  json({ ok: false, error: "Voice notes are not set up for this workspace." }, 422);
let refuseHeld: (() => void) | undefined;

export const voice: Feature = {
  select() {
    refuseHeld?.();
    noteCounts.clear();
    lastVoice = { type: "", bytes: 0, requestId: "" };
  },
  workspaceDeleted(workspace) {
    noteCounts.delete(workspace);
  },
  open: [
    (request, { url }) => {
      if (url.pathname === "/test/voice/refuse" && request.method === "POST") {
        if (refuseHeld === undefined) return json({ ok: false }, 409);
        refuseHeld();
        return json({ ok: true });
      }
      const voiced = /^\/test\/voice\/(.+)$/.exec(url.pathname);
      if (voiced !== null && request.method === "GET") {
        const holds =
          lastVoice.type === decodeURIComponent(voiced[1]!) &&
          lastVoice.bytes > 0 &&
          lastVoice.requestId !== "";
        return json({ holds, lastVoice }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
  api: [
    (request, { url, path: apiPath, workspace = "" }) => {
      if (apiPath === "/api/voice-notes" && request.method === "POST") {
        received.set("voice-notes", (received.get("voice-notes") ?? 0) + 1);
        return request.arrayBuffer().then(async (body) => {
          const conversationId = Number(url.searchParams.get("conversationId"));
          lastVoice = {
            type: (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim(),
            bytes: body.byteLength,
            requestId: url.searchParams.get("requestId") ?? "",
          };
          if (mode.voice === "held-refusal") {
            if (refuseHeld !== undefined) return json({ ok: false }, 409);
            const held = Promise.withResolvers<void>();
            refuseHeld = () => {
              refuseHeld = undefined;
              held.resolve();
            };
            await held.promise;
            return unavailable();
          }
          if (mode.voice === "unavailable") return unavailable();
          if (body.byteLength === 0)
            return json({ ok: false, error: "That recording is empty." }, 422);
          const voiceNotes = (noteCounts.get(workspace) ?? 0) + 1;
          noteCounts.set(workspace, voiceNotes);
          const author = url.searchParams.get("username") ?? "kim";
          const seconds =
            Math.max(1, Math.round(Number(url.searchParams.get("durationMs")) / 1000)) || 42;
          // The Worker's entry for a voice note: the person's words, the note's length, and where the recording is kept.
          const at = Date.now();
          for (const socket of workspaceSockets(workspace, mode.scenario)) {
            socket.data.next += 1;
            append(socket, conversationId, {
              id: 700 + voiceNotes,
              conversationId,
              kind: "app.person-input",
              data: {
                author,
                text: VOICE_TRANSCRIPT,
                images: [],
                at,
                voice: { seconds, path: `voice/note-${voiceNotes}.wav` },
              },
              model: [{ role: "user", content: `[${author}]\n${VOICE_TRANSCRIPT}`, timestamp: at }],
            });
          }
          return json({ ok: true, submissionId: 1 });
        });
      }
      return undefined;
    },
  ],
};
