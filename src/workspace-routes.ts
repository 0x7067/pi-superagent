import { type Authorization, withVerifiedIdentity } from "./auth.ts";
import { normalizeUsername } from "./identity.ts";
import { workspaceDirectory } from "./session-index.ts";
import { triggerApi } from "./trigger-routes.ts";
import {
  isWorkspaceId,
  REPO_SESSION_ID,
  type WorkspaceId,
  type WorkspaceSummary,
  workspaceName,
  workspaceOwner,
  workspaceSessionName,
  workspaceUrl,
} from "./workspaces.ts";

/**
 * The signed-in routes of the workspaces people create (ADR 0001): a person lists theirs and creates one, and reaches
 * each one's chat, settings and triggers. A workspace answers only its own person; another's is not found.
 *
 * - `GET /api/workspaces`: the person's workspaces, newest first, and the repository this deployment serves, if any.
 * - `POST /api/workspaces` `{name?, id?}`: creates one. A client that sends its own `id` may repeat the request safely.
 * - `/api/workspaces/<id>/sessions`, `/sessions/repo` (the socket), `/identity`, `/config` and `/triggers[/<id>]`:
 *   the same calls a shared instance answers under `/api/instances/<id>/`, so the app speaks to both one way.
 */

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

export const workspaceRoute = /^\/api\/workspaces(?:\/([^/]+)(?:\/(.+?))?)?\/?$/u;

type WorkspaceEnv = Pick<Env, "SESSIONS" | "SESSION_INDEX" | "VERSION" | "GITHUB_REPO">;

const listed = (workspace: WorkspaceSummary) => ({ ...workspace, url: workspaceUrl(workspace.id) });

export async function workspaceApi(
  request: Request,
  env: WorkspaceEnv,
  authorization: Extract<Authorization, { ok: true }>,
  match: RegExpExecArray,
): Promise<Response> {
  const url = new URL(request.url);
  // A browser's request from another page is refused; a native client sends no Origin.
  const origin = request.headers.get("Origin");
  if (request.method !== "GET" && origin !== null && origin !== url.origin)
    return reply({ error: "Cross-origin request" }, 403);
  const owner = workspaceOwner(authorization);
  const directory = workspaceDirectory(env);
  const [, id, operation] = match;

  if (id === undefined) {
    if (request.method === "GET")
      return reply(
        {
          workspaces: (await directory.listWorkspaces(owner)).map(listed),
          ...(env.GITHUB_REPO === ""
            ? {}
            : { repository: { name: env.GITHUB_REPO, url: `/chat/1` } }),
        },
        200,
      );
    if (request.method !== "POST")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
    const input: unknown = await request.json().catch(() => ({}));
    const fields =
      typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
    if (fields.id !== undefined && !isWorkspaceId(fields.id))
      return reply({ error: "A workspace id is a lowercase UUID" }, 400);
    // A UUID crypto makes is lowercase, as a workspace id is.
    const wanted = isWorkspaceId(fields.id) ? fields.id : (crypto.randomUUID() as WorkspaceId);
    const made = await directory.createWorkspace(
      owner,
      wanted,
      workspaceName(fields.name),
      Date.now(),
    );
    return made === undefined
      ? reply({ error: "This workspace id is taken" }, 409)
      : reply({ workspace: listed(made) }, 200);
  }

  if (!isWorkspaceId(id)) return reply({ error: "Not found" }, 404);
  const workspace = await directory.ownedWorkspace(owner, id);
  if (workspace === undefined) return reply({ error: "Not found" }, 404);
  const session = env.SESSIONS.getByName(workspaceSessionName(id));
  const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";

  if (operation === undefined) {
    if (request.method !== "GET")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
    return reply({ workspace: listed(workspace) }, 200);
  }
  if (operation === "sessions" && request.method === "GET") {
    // The workspace's one session, as the app's list reads a scope: its name stands where a repository's would.
    return reply(
      {
        sessions: [
          {
            id: REPO_SESSION_ID,
            title: workspace.title ?? "New workspace",
            repo: "",
            createdAt: workspace.createdAt,
            activeAt: workspace.createdAt,
            url: workspaceUrl(id),
          },
        ],
        version: env.VERSION.tag ?? "",
      },
      200,
    );
  }
  if (operation === "identity" && request.method === "GET") {
    const username = normalizeUsername(authorization.email?.split("@")[0] ?? "");
    return username === ""
      ? reply({ error: "No signed-in identity" }, 404)
      : reply({ username }, 200);
  }
  if (operation === `sessions/${REPO_SESSION_ID}` && request.method === "GET") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return reply({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    return session.fetch(withVerifiedIdentity(request, authorization));
  }
  if (operation === "config") {
    if (request.method === "GET") return reply(await session.configView(), 200);
    if (request.method === "DELETE") return reply(await session.clearConfigOverride(by), 200);
    if (request.method !== "PUT")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
    const input: unknown = await request.json().catch(() => null);
    const text =
      typeof input === "object" && input !== null ? (input as { text?: unknown }).text : undefined;
    if (typeof text !== "string") return reply({ error: "the settings need a text document" }, 400);
    const result = await session.setConfigOverride({ text, by });
    return reply(result, result.ok ? 200 : 400);
  }
  const triggers = /^triggers(?:\/([^/]+))?$/u.exec(operation);
  if (triggers !== null) return triggerApi(request, session, by, triggers[1]);
  return reply({ error: "Not found" }, 404);
}
