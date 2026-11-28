import type { Draft } from "../../../src/protocol.ts";
// Drafts: what each person was writing, kept under their name as the Worker keeps it.
// Drafts: s-draft starts with a stored draft for the person who connects (words, a quote and an image reference), and
// every session keeps drafts per person, as the Worker does. POST /test/draft clears them; GET /test/draft reads the
// last one saved and whose it was.
import { json, send, type Feature, type Socket } from "../core.ts";

/** Each person's draft, as the Worker keeps it under the person's name: what they were writing, not the session's. */
export const drafts = new Map<string, Draft>();
/** The last draft a client saved, and whose it was, as `/test/draft` reads it back. */
let lastDraft: Draft | null = null;
let lastDraftOf = "";

export const draftsFeature: Feature = {
  connecting(socket: Socket) {
    // The session `s-draft` holds this person's unsent message, as a session that outlived a reload does: words, the
    // quote they were answering, and an image whose file the store no longer holds, so the restore must keep the words.
    if (socket.data.id === "s-draft") {
      drafts.set(socket.data.username, {
        text: "Half a thought about the deploy",
        quoteAuthor: "kim",
        quoteText: "The deploy needs a second look",
        conversationId: 1,
        images: [{ path: "/tmp/gone.png", type: "image/png", name: "gone.png", bytes: 12 }],
      });
    }
  },
  snapshot: (socket: Socket) =>
    // The person's own draft: what they were writing, and no one else's.
    drafts.has(socket.data.username) ? { draft: drafts.get(socket.data.username) } : {},
  commands: {
    "draft.save"(socket, command, result) {
      // What the person is writing, under their own name: their snapshot carries it back, and nobody else's does.
      lastDraft = command.draft;
      lastDraftOf = socket.data.username;
      drafts.set(socket.data.username, command.draft);
      send(socket, { ...result, ok: true });
    },
    "draft.clear"(socket, command, result) {
      const owner = socket.data.username;
      if (
        command.conversationId === undefined ||
        drafts.get(owner)?.conversationId === command.conversationId
      ) {
        drafts.delete(owner);
        lastDraft = null;
        lastDraftOf = owner;
      }
      send(socket, { ...result, ok: true });
    },
  },
  open: [
    (request, { url }) => {
      if (url.pathname === "/test/draft") {
        if (request.method === "POST") {
          drafts.clear();
          lastDraft = null;
          lastDraftOf = "";
          return json({ ok: true });
        }
        return json({ of: lastDraftOf, draft: lastDraft }, 200);
      }
      return undefined;
    },
  ],
};
