import { showReturn } from "./stop.ts";
import { EMPTY_DRAFT, planDraftWrite, type Draft } from "../../../src/draft.ts";
import { json, send, type Feature, type Socket } from "../core.ts";

// The Worker stores a person's draft inside their workspace's session.
// An explicit null keeps the seeded scenario from recreating a cleared draft on reconnect.
const workspaces = new Map<string, Map<string, Draft | null>>();
let lastSaved: { of: string; draft: Draft | null } = { of: "", draft: null };

function draftsIn(workspace: string): Map<string, Draft | null> {
  let drafts = workspaces.get(workspace);
  if (drafts === undefined) {
    drafts = new Map();
    workspaces.set(workspace, drafts);
  }
  return drafts;
}

export function clearDrafts(workspace?: string): void {
  if (workspace !== undefined) {
    workspaces.delete(workspace);
    return;
  }
  workspaces.clear();
  lastSaved = { of: "", draft: null };
}

function saveDraft(socket: Socket, draft: Draft, onlyConversation?: number): void {
  const { workspace, username } = socket.data;
  const drafts = draftsIn(workspace);
  const update = planDraftWrite({
    draft,
    currentConversation: drafts.get(username)?.conversationId,
    onlyConversation,
  });
  if (update.kind === "keep") return;
  const saved = update.kind === "save" ? update.draft : null;
  if (saved !== null || socket.data.id === "s-draft") drafts.set(username, saved);
  else drafts.delete(username);
  lastSaved = { of: username, draft: saved };
}

export const draftsFeature: Feature = {
  select() {
    clearDrafts();
  },
  workspaceDeleted: clearDrafts,
  connecting(socket) {
    if (socket.data.id !== "s-draft") return;
    // The draft survived a reload, but its image file is missing.
    const { workspace, username } = socket.data;
    const drafts = draftsIn(workspace);
    if (!drafts.has(username))
      drafts.set(username, {
        text: "Half a thought about the deploy",
        quoteAuthor: "kim",
        quoteText: "The deploy needs a second look",
        conversationId: 1,
        images: [{ path: "/tmp/gone.png", type: "image/png", name: "gone.png", bytes: 12 }],
      });
  },
  snapshot(socket) {
    const { workspace, username } = socket.data;
    const draft = workspaces.get(workspace)?.get(username);
    return draft ? { draft } : {};
  },
  commands: {
    "draft.save"(socket, command, result) {
      saveDraft(socket, command.draft);
      if (command.recovered) showReturn(socket, command.draft.conversationId, command.recovered);
      send(socket, { ...result, ok: true });
    },
    "draft.clear"(socket, command, result) {
      saveDraft(socket, EMPTY_DRAFT, command.conversationId);
      send(socket, { ...result, ok: true });
    },
  },
  open: [
    (request, { url }) => {
      if (url.pathname !== "/test/draft") return undefined;
      if (request.method === "POST") {
        clearDrafts();
        return json({ ok: true });
      }
      return json(lastSaved, 200);
    },
  ],
};
