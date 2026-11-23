import { type Authorization, withVerifiedIdentity } from "./auth.ts";
import { normalizeUsername } from "./identity.ts";
import { workspaceDirectory } from "./session-index.ts";
import { triggerApi } from "./trigger-routes.ts";
import { BROWSER_PATH, browserRoute } from "./browser.ts";
import { grantRedirect } from "./pages.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import { spendRoute } from "./spend-route.ts";
import { computerAction, computerRoute } from "./computer-route.ts";
import { laptopRoute } from "./laptop/route.ts";
import { voiceNoteRoute } from "./voice-route.ts";
import { appsApi } from "./workspace-apps.ts";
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
 * - `DELETE /api/workspaces/<id>`: deletes it and everything it holds (`SessionIndex.deleteWorkspace`). 200 once
 *   nothing of it is left; 202 when it is gone from every route and the rest is released in the background; 404 for
 *   a workspace the person does not hold, one already deleted included. The repository's workspace is not a
 *   workspace of this list, and is not deleted here.
 * - `GET /api/workspaces/<id>/primary-bot` reads the selected bot; `PUT` with `{conversationId}` selects one.
 * - `/api/workspaces/<id>/sessions`, `/sessions/repo` (the socket), `/identity`, `/config`, `/triggers[/<id>]`,
 *   `/spend`, `/voice-notes`, `/apps…`, `/pages/<item>`, the computer's Settings (`/machine…`) and its browser
 *   (`/computer/…`): the same calls the repository's workspace answers under `/api/`, so the app speaks to both one
 *   way.
 */

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

export const workspaceRoute = /^\/api\/workspaces(?:\/([^/]+)(?:\/(.*))?)?\/?$/u;

type WorkspaceEnv = Pick<Env, "SESSIONS" | "SESSION_INDEX" | "VERSION" | "GITHUB_REPO" | "BROWSER">;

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
  const [, id, rest] = match;
  // The browser's pages keep their trailing slash: the take-over page loads its screen from `screen/` beside it, so
  // `computer/` is the page and `computer` a redirect to it. Every other call reads the same with or without one.
  const operation =
    rest === undefined || rest === ""
      ? undefined
      : rest.startsWith(BROWSER_PATH)
        ? rest
        : rest.replace(/\/$/u, "");

  if (id === undefined) {
    if (request.method === "GET")
      return reply(
        {
          workspaces: (await directory.listWorkspaces(owner)).map(listed),
          ...(env.GITHUB_REPO === ""
            ? {}
            : { repository: { name: env.GITHUB_REPO, url: `/repo/chat/1` } }),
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
  // Before the ownership check below, which no longer finds a workspace once its deletion began: asking again while
  // it runs waits for it and answers the same.
  if (operation === undefined && request.method === "DELETE") {
    const deletion = await directory.deleteWorkspace(owner, id);
    if (deletion === "absent") return reply({ error: "Not found" }, 404);
    return reply({ deleted: deletion === "deleted" }, deletion === "deleted" ? 200 : 202);
  }
  const workspace = await directory.ownedWorkspace(owner, id);
  if (workspace === undefined) return reply({ error: "Not found" }, 404);
  const session = env.SESSIONS.getByName(workspaceSessionName(id));
  const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";

  if (operation === undefined) {
    if (request.method !== "GET")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, DELETE" });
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
  if (operation === "primary-bot") {
    if (request.method === "GET") return reply({ conversationId: await session.primaryBot() }, 200);
    if (request.method !== "PUT")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, PUT" });
    const input: unknown = await request.json().catch(() => null);
    const conversationId =
      typeof input === "object" && input !== null
        ? (input as { conversationId?: unknown }).conversationId
        : undefined;
    if (
      typeof conversationId !== "number" ||
      !Number.isSafeInteger(conversationId) ||
      conversationId < 1
    )
      return reply({ error: "Choose a valid conversation id." }, 400);
    const result = await session.choosePrimaryBot(conversationId);
    return reply(result, result.ok ? 200 : 400);
  }
  if (operation === "identity" && request.method === "GET") {
    const username = normalizeUsername(authorization.email?.split("@")[0] ?? "");
    return username === ""
      ? reply({ error: "No signed-in identity" }, 404)
      : reply({ username }, 200);
  }
  // A person's own machine, connected as a computer of the workspace (ADR 0003): only a device token opens it.
  if (operation === `sessions/${REPO_SESSION_ID}/laptop`)
    return laptopRoute(request, authorization, () =>
      session.fetch(withVerifiedIdentity(request, authorization)),
    );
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
  // The workspace's weekly pool of model spend.
  if (operation === "spend")
    return spendRoute(request.method, () => request.text(), session, by, reply);
  // A voice note a person recorded: its bytes come over HTTP, as no socket frame should carry them.
  if (operation === "voice-notes")
    return voiceNoteRoute(
      withVerifiedIdentity(request, authorization),
      session,
      normalizeUsername(authorization.email?.split("@")[0] ?? "") || "Guest",
    );
  // The workspace's computer: its disk, Recover and Reset.
  const machine = computerAction(operation);
  if (machine !== undefined) return computerRoute(request.method, machine, session, by, reply);
  // The workspace's connected apps, MCP servers and vault.
  if (operation === "apps" || operation.startsWith("apps/"))
    return appsApi(request, session, by, operation.slice(4));
  // A Library item the person opens: the grant that shows it on the public pages path.
  const pageItem = /^pages\/([^/]+)$/u.exec(operation)?.[1];
  if (pageItem !== undefined) {
    if (request.method !== "GET")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
    return grantRedirect(await session.pageGrant(pageItem));
  }
  // The workspace's browser: its person watches the screen and takes it over (src/browser.ts). Its stream answers only
  // this origin's own page.
  if (operation === BROWSER_PATH.slice(0, -1))
    return new Response(null, { status: 308, headers: { Location: `${url.pathname}/` } });
  if (operation.startsWith(BROWSER_PATH)) {
    if (
      request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
      request.headers.get("Origin") !== url.origin
    )
      return reply({ error: "Cross-origin request" }, 403);
    return browserRoute(
      withVerifiedIdentity(request, authorization),
      env.BROWSER as DurableObjectNamespace<BrowserComputer>,
      env.SESSIONS.idFromName(workspaceSessionName(id)).toString(),
      operation.slice(BROWSER_PATH.length),
      {
        session,
        author: normalizeUsername(authorization.email?.split("@")[0] ?? "") || "Guest",
      },
    );
  }
  return reply({ error: "Not found" }, 404);
}
