import type { Authorization } from "./auth.ts";
import { BROWSER_PATH, browserRoute } from "./browser.ts";
import { computerAction, computerRoute } from "./computer-route.ts";
import { normalizeUsername } from "./identity.ts";
import { grantRedirect } from "./pages.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import { spendRoute } from "./spend-route.ts";
import { triggerApi } from "./trigger-routes.ts";
import { voiceNoteRoute } from "./voice-route.ts";
import { appsApi, appsRoute } from "./workspace-apps.ts";
import { repoSessionName, type WorkspaceId, workspaceSessionName } from "./workspaces.ts";

type Scope =
  | { readonly kind: "repository"; readonly repository: string }
  | { readonly kind: "personal"; readonly id: WorkspaceId };
type Reply = (body: unknown, status: number, headers?: HeadersInit) => Response;

function matchOperation(operation: string, repository: boolean) {
  switch (operation) {
    case "config":
    case "spend":
    case "voice-notes":
      return { kind: operation };
    case BROWSER_PATH.slice(0, -1):
      return { kind: "browser-redirect" } as const;
  }
  if (operation.startsWith(BROWSER_PATH))
    return { kind: "browser", path: operation.slice(BROWSER_PATH.length) } as const;
  const apps = appsRoute.exec(`/api/${operation}`);
  if (apps !== null) return { kind: "apps", path: apps[1] ?? "" } as const;

  // Repository URLs historically accept a trailing slash only on some routes. Personal URLs arrive normalized
  // by their address handler, which keeps the browser's slash for its relative screen links.
  const path = repository ? operation.replace(/\/$/u, "") : operation;
  const machine = computerAction(path);
  if (machine !== undefined) return { kind: "machine", action: machine } as const;
  const triggers = /^triggers(?:\/([^/]+))?$/u.exec(path);
  if (triggers !== null) return { kind: "triggers", id: triggers[1] } as const;
  const page = /^pages\/([^/]+)$/u.exec(path)?.[1];
  if (page !== undefined) return { kind: "page", id: page } as const;
  return undefined;
}

/** Dispatch the operations shared by repository and personal workspaces after authorization and ownership checks. */
export async function workspaceSessionRoute(
  request: Request,
  env: Pick<Env, "SESSIONS" | "BROWSER">,
  authorization: Extract<Authorization, { ok: true }>,
  scope: Scope,
  operation: string,
  reply: Reply,
): Promise<Response | undefined> {
  const repository = scope.kind === "repository";
  const route = matchOperation(operation, repository);
  if (route === undefined) return undefined;
  const { method } = request;
  if (route.kind === "browser-redirect")
    return new Response(null, {
      status: 308,
      headers: { Location: `${new URL(request.url).pathname}/` },
    });
  if (route.kind === "page" && method !== "GET")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  if (repository && scope.repository === "")
    return reply({ error: "No repository is served" }, 404);

  if (route.kind === "machine" || route.kind === "browser") {
    const upgrade =
      route.kind === "browser" && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    // The personal workspace's handler already checks origins on writes. Its browser stream also requires
    // the same origin for WebSocket upgrades. The repository requires an origin on Access-authenticated writes
    // to the computer and on Access-authenticated browser upgrades.
    const requireOrigin = repository
      ? authorization.via === "access" && (method !== "GET" || upgrade)
      : upgrade;
    if (requireOrigin && request.headers.get("Origin") !== new URL(request.url).origin)
      return reply({ error: "Cross-origin request" }, 403);
  }

  const name = repository ? repoSessionName(scope.repository) : workspaceSessionName(scope.id);
  const session = env.SESSIONS.getByName(name);
  const username = normalizeUsername(authorization.email?.split("@")[0] ?? "");
  const by = username || "the admin token";
  switch (route.kind) {
    case "config": {
      if (method === "GET") return reply(await session.configView(), 200);
      if (method === "DELETE") return reply(await session.clearConfigOverride(by), 200);
      if (method !== "PUT")
        return reply({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
      let input: unknown;
      try {
        input = await request.json();
      } catch {
        if (repository) return reply({ error: "invalid JSON" }, 400);
      }
      if (
        typeof input !== "object" ||
        input === null ||
        !("text" in input) ||
        typeof input.text !== "string"
      )
        return reply(
          {
            error: repository
              ? "the override needs a text document"
              : "the settings need a text document",
          },
          400,
        );
      const result = await session.setConfigOverride({ text: input.text, by });
      return reply(result, result.ok ? 200 : 400);
    }
    case "triggers":
      return triggerApi(request, session, by, route.id);
    case "spend":
      return spendRoute(method, () => request.text(), session, by, reply);
    case "machine":
      return computerRoute(method, route.action, session, by, reply);
    case "page":
      return grantRedirect(await session.pageGrant(route.id));
    case "voice-notes":
      return voiceNoteRoute(request, session, username || "Guest");
    case "apps":
      return appsApi(request, session, by, route.path);
    case "browser":
      return browserRoute(
        request,
        env.BROWSER as DurableObjectNamespace<BrowserComputer>,
        env.SESSIONS.idFromName(name).toString(),
        route.path,
        { session, author: username || "Guest" },
      );
  }
}
