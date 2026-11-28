// The person's workspaces, which serve no repository: listed, made, deleted, and each one's Main.
import { json, mode, send, sessionOf, sockets, type Feature, type Socket } from "../core.ts";
import { clearConversationState, conversationState } from "../conversation-state.ts";
import { workspaceReply } from "../workspace-replies.ts";
import { clearDrafts } from "./drafts.ts";

/** The GET /primary-bot answers held while `mode.primary` is "hold", released when it is "ok" again. */
export let primaryHeld: (() => void)[] = [];
/** The workspaces the person made in this run, newest first, with what waits for them in each. */
export const workspaces: Array<{ id: string; title: string; pending?: number }> = [];
/** How many workspaces the person has made in this run, for an unnamed one's placeholder name, as the Worker numbers it. */
let made = 0;
const workspacePrimaryBots = new Map<string, number>();

function deleteWorkspace(scope: string): Response {
  const at = workspaces.findIndex((each) => each.id === scope);
  if (at === -1) return json({ error: "Not found" }, 404);
  if (mode.workspaceDelete === "refused")
    return json({ error: "The workspace could not be deleted right now." }, 500);
  workspaces.splice(at, 1);
  workspacePrimaryBots.delete(scope);
  clearConversationState(scope);
  clearDrafts(scope);
  return json({ deleted: true });
}

export const workspacesFeature: Feature = {
  select(scenario) {
    // s-question: two workspaces besides the repository's, the older one with two things waiting.
    if (scenario === "s-question")
      workspaces.splice(
        0,
        workspaces.length,
        { id: "ws-trip", title: "Trip planning" },
        { id: "ws-taxes", title: "Taxes", pending: 2 },
      );
    // s-entry-held: one workspace, which a slow Worker has not opened yet (its Main is not known), for the picture of `/`
    // while it opens; scripts/app-shot.mjs waits for a live chat, so it is taken with `exact-build.mjs shot` directly.
    mode.primary = scenario === "s-entry-held" ? "hold" : "ok";
    if (scenario === "s-entry-held")
      workspaces.splice(0, workspaces.length, { id: "ws-a", title: "My workspace" });
  },
  snapshot: (socket: Socket) =>
    workspacePrimaryBots.has(socket.data.workspace)
      ? { primaryBot: workspacePrimaryBots.get(socket.data.workspace) }
      : {},
  account: [
    (request, { url }) => {
      // The person's workspaces, which serve no repository: listed and made here, and each one opened as a scope below.
      if (url.pathname === "/api/workspaces") {
        if (request.method === "POST")
          return request
            .json()
            .catch(() => ({}))
            .then((body: { id?: unknown }) => {
              const id = typeof body.id === "string" ? body.id : `ws-${workspaces.length + 1}`;
              if (!workspaces.some((each) => each.id === id)) {
                made = workspaces.length === 0 ? 1 : made + 1;
                workspaces.unshift({
                  id,
                  title: made === 1 ? "My workspace" : `Workspace ${made}`,
                });
              }
              const title = workspaces.find((each) => each.id === id)?.title ?? "";
              return json({
                workspace: { id, title, url: `/ws/${id}?open=primary` },
              });
            });
        return json({
          workspaces: workspaces.map((each) => ({ ...each, url: `/ws/${each.id}?open=primary` })),
          ...(mode.served ? { repository: { name: "acme/web", url: "/repo/chat/1" } } : {}),
        });
      }
      return undefined;
    },
    (request, { url }) => {
      // Deleting one: it leaves the list, and none of its routes answers; one already gone is not found.
      const deleting = /^\/api\/workspaces\/([^/]+)\/?$/u.exec(url.pathname);
      if (deleting !== null && request.method === "DELETE") {
        const scope = deleting[1]!;
        return workspaceReply(scope, "workspace", request.method, deleteWorkspace(scope));
      }
      return undefined;
    },
  ],
  // A workspace's own routes, inside its scope.
  api: [
    (request, { path, workspace }) => {
      if (workspace !== undefined && path === "/api/primary-bot") {
        const scope = workspace;
        if (request.method === "GET") {
          const answer = () => json({ conversationId: workspacePrimaryBots.get(scope) ?? 1 });
          if (mode.primary !== "hold") return answer();
          return new Promise<void>((release) => primaryHeld.push(release)).then(answer);
        }
        if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
        return request.json().then(({ conversationId }) => {
          const { personChats, deletedChats } = conversationState(scope);
          const bot = personChats.find(({ id }) => id === conversationId && !deletedChats.has(id));
          if (
            conversationId !== 1 &&
            (bot === undefined || bot.archived || bot.members !== undefined)
          )
            return json({ ok: false, error: "Choose an active bot from this workspace." }, 400);
          if (conversationId === 1) workspacePrimaryBots.delete(scope);
          else workspacePrimaryBots.set(scope, conversationId);
          for (const socket of sockets)
            if (socket.data.workspace === scope)
              send(socket, { type: "session.snapshot", session: sessionOf(socket) });
          return json({ ok: true, conversationId });
        });
      }
      return undefined;
    },
    (request, { path, workspace }) => {
      if (workspace !== undefined && path === "/api/sessions")
        return json({
          sessions: [
            {
              id: "repo",
              title: workspaces.find((each) => each.id === workspace)?.title ?? "",
              repo: "",
              activeAt: 2000,
            },
          ],
        });
      return undefined;
    },
  ],
};
