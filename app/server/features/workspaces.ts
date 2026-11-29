// The person's workspaces, which serve no repository: listed, made, deleted, and each one's Main.
import { WORKSPACE_DELETED_CLOSE } from "../../../src/protocol.ts";
import {
  features,
  json,
  mode,
  send,
  sessionOf,
  workspaceSockets,
  type Feature,
  type Socket,
} from "../core.ts";
import { conversationState } from "../conversation-state.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

const workspaceDeletionReply = workspaceReplyFor("workspace");
const primaryBotReply = workspaceReplyFor("primary-bot");

/** The GET /primary-bot answers held while `mode.primary` is "hold", released when it is "ok" again. */
const primaryHeld: (() => void)[] = [];

let primaryRefusal: string | undefined;

export function setPrimaryMode(primary: string, refusal?: string): void {
  mode.primary = primary;
  primaryRefusal = primary === "refuse-write" ? refusal : undefined;
  if (primary === "ok") for (const release of primaryHeld.splice(0)) release();
}
/** The workspaces the person made in this run, newest first, with what waits for them in each. */
const workspaces: Array<{ id: string; title: string; pending?: number }> = [];
/** How many workspaces the person has made in this run, for an unnamed one's placeholder name, as the Worker numbers it. */
let made = 0;
let allocated = 0;
const workspacePrimaryBots = new Map<string, number>();

export function hasWorkspace(id: string): boolean {
  return workspaces.some((workspace) => workspace.id === id);
}

function allocateWorkspace(): string {
  let id: string;
  do {
    id = `ws-${++allocated}`;
  } while (hasWorkspace(id));
  return id;
}

function deleteWorkspace(scope: string): Response {
  const at = workspaces.findIndex((each) => each.id === scope);
  if (at === -1) return json({ error: "Not found" }, 404);
  if (mode.workspaceDelete === "refused")
    return json({ error: "The workspace could not be deleted right now." }, 500);
  workspaces.splice(at, 1);
  workspacePrimaryBots.delete(scope);
  for (const socket of workspaceSockets(scope)) socket.close(1000, WORKSPACE_DELETED_CLOSE);
  for (const feature of features) feature.workspaceDeleted?.(scope);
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
    setPrimaryMode(scenario === "s-entry-held" ? "hold" : "ok");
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
              const id = typeof body.id === "string" ? body.id : allocateWorkspace();
              if (!hasWorkspace(id)) {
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
        return workspaceDeletionReply(scope, request.method, deleteWorkspace(scope));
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
        const answer = request.json().then(({ conversationId }) => {
          const { personChats, deletedChats } = conversationState(scope);
          const bot = personChats.find(({ id }) => id === conversationId && !deletedChats.has(id));
          if (
            mode.primary === "refuse-write" ||
            (conversationId !== 1 &&
              (bot === undefined || bot.archived || bot.members !== undefined))
          )
            return json(
              { ok: false, error: primaryRefusal ?? "Choose an active bot from this workspace." },
              400,
            );
          if (conversationId === 1) workspacePrimaryBots.delete(scope);
          else workspacePrimaryBots.set(scope, conversationId);
          for (const socket of workspaceSockets(scope, mode.scenario))
            send(socket, { type: "session.snapshot", session: sessionOf(socket) });
          return json({ ok: true, conversationId });
        });
        return primaryBotReply(scope, request.method, answer);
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
