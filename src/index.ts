import { authorize, issuePersonToken, withVerifiedIdentity } from "./auth.ts";
import { isWorkspaceId, REPO_SESSION_ID, repoSessionName } from "./workspaces.ts";
import { instanceDirectory, sessionIndex, templateStore } from "./session-index.ts";
import { templatePreview } from "./templates.ts";
import { normalizeUsername } from "./identity.ts";
import { ROOT_CONVERSATION_ID } from "./protocol.ts";
import { hookRoute, slackCall, slackHookRoute, triggerCall } from "./trigger-routes.ts";
import { PAGE_ROUTE } from "./page-paths.ts";
import { servePage } from "./pages-route.ts";
import { routeEmail } from "./email-route.ts";
import { oauthCall, oauthRoute } from "./oauth-routes.ts";
import { workspaceApi, workspaceRoute } from "./workspace-routes.ts";
import { workspaceSessionRoute } from "./workspace-session-routes.ts";
import { devicesApi, devicesRoute } from "./device-routes.ts";
import { connectorScript, LAPTOP_CONNECTOR_PATH, laptopRoute } from "./laptop/route.ts";
import { conversationFromLink } from "./client/conversation-link.ts";

export { Session } from "./session.ts";
export { SessionIndex } from "./session-index.ts";
// The sandboxes (NimbusSession, BrowserComputer) are another Worker: src/sandboxes.ts.

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

/**
 * A path of the web app as its router declares them: no trailing slash but the root's, and one leading slash, so the
 * redirect it makes never names another host (`//host`).
 */
const appPath = (pathname: string): string =>
  `/${pathname.replace(/^\/+/u, "").replace(/\/+$/u, "")}`;

const legacyChatPath = /^\/chat\/([^/]+)$/u;
const legacySessionPath = /^\/sessions\/[^/]+$/u;

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // A trigger's caller presents its bearer key, never an Access sign-in: Access must let this path through, as it
    // does the webhooks below. It serves the repository's workspace and, with `?workspace=`, a person's.
    // Slack's Events API signs its calls with the Slack app's signing secret, which the workspace checks (src/slack.ts).
    if (slackHookRoute.test(url.pathname)) return slackCall(request, env);
    // An app's sign-in (src/oauth-routes.ts): the client document, the start link and the provider's callback. Their
    // credentials are a one-time state and a cookie in the browser that started the sign-in, never Access.
    const oauth = oauthRoute.exec(url.pathname);
    if (oauth !== null) return oauthCall(request, env, oauth);
    const hook = hookRoute.exec(url.pathname);
    if (hook !== null) return triggerCall(request, env, hook[1]!);
    // A published page's link opens it by itself: a share token or a grant, never the app's sign-in.
    const page = PAGE_ROUTE.exec(url.pathname);
    if (page !== null) return servePage(request, env, page);

    if (!url.pathname.startsWith("/api/")) {
      // The app's router matches a path only as written, and none of its routes ends in "/": `/ws/<id>/` would open
      // no workspace. Such a path is the same page without its slash (wrangler.jsonc sends it here before the shell).
      const page = appPath(url.pathname);
      const chat = legacyChatPath.exec(page);
      // Old bookmarks get their canonical address before the app starts. Reloading or resizing cannot restore
      // the legacy route while the app is still opening the conversation.
      const legacy = chat !== null || legacySessionPath.test(page);
      const destination = legacy
        ? `/repo/chat/${conversationFromLink(chat?.[1] ?? url.searchParams.get("conversation")) ?? ROOT_CONVERSATION_ID}`
        : page;
      if (destination !== url.pathname)
        return new Response(null, { status: 308, headers: { Location: destination + url.search } });
      return env.ASSETS.fetch(request);
    }

    // Every chat route spends model credits: only Cloudflare Access users and the admin token get through.
    const authorization = await authorize(request, env);
    if (!authorization.ok) return json({ error: authorization.reason }, 401);
    // The workspaces a person creates, which serve no repository: listed, created and reached under their own path.
    const workspace = workspaceRoute.exec(url.pathname);
    if (workspace !== null) return workspaceApi(request, env, authorization, workspace);
    const verified = withVerifiedIdentity(request, authorization);

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      // The one session is the served repository's. Rows an index kept of earlier chats stay stored and unlisted.
      // The version's tag is its commit (the deploy workflow sets it); a build deployed another way has none.
      const version = env.VERSION.tag ?? "";
      if (env.GITHUB_REPO === "") return json({ sessions: [], version }, 200);
      const index = sessionIndex(env);
      // The index knows which stored title names a repository this deployment does not serve, so the list shows
      // none of those: the repository's name stands in, and the session's next request names it again.
      let sessions = (await index.list(env.GITHUB_REPO)).filter(({ id }) => id === REPO_SESSION_ID);
      // It exists from the first delivery on; list it before anyone opens it.
      if (sessions.length === 0) {
        await index.touch(REPO_SESSION_ID, Date.now());
        sessions = (await index.list(env.GITHUB_REPO)).filter(({ id }) => id === REPO_SESSION_ID);
      }
      return json(
        {
          // The title is what the agent named the session after its work; the repository's name stands in until then,
          // and names the repository in `repo` whatever the title says.
          sessions: sessions.map((session) => ({
            ...session,
            title: session.title ?? env.GITHUB_REPO,
            repo: env.GITHUB_REPO,
            url: `/repo/chat/${ROOT_CONVERSATION_ID}`,
          })),
          version,
        },
        200,
      );
    }

    const legacy = /^\/api\/sessions\/retired-instances(?:\/([^/]+))?$/u.exec(url.pathname);
    if (legacy !== null) {
      if (authorization.via !== "token" || !request.headers.has("Authorization"))
        return json({ error: "Only the admin token manages retired instances" }, 403);
      const id = legacy[1];
      const directory = instanceDirectory(env);
      if (id === undefined && request.method === "GET")
        return json({ instances: await directory.instanceIds() }, 200, {
          "Cache-Control": "no-store",
        });
      if (!isWorkspaceId(id)) return json({ error: "No such retired instance" }, 404);
      if (request.method !== "DELETE")
        return json({ error: "Method not allowed" }, 405, { Allow: "DELETE" });
      const queued = await directory.retireInstances([id]);
      return queued === 1
        ? json({ queued: true }, 202, { "Cache-Control": "no-store" })
        : json({ error: "No such retired instance" }, 404);
    }

    if (url.pathname === "/api/sessions/repo/reset") {
      if (request.method !== "POST")
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      if (authorization.via !== "token" || !request.headers.has("Authorization"))
        return json({ error: "Only the admin token resets the repository workspace" }, 403);
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      const input = (await verified.json().catch(() => null)) as {
        repository?: unknown;
        requestId?: unknown;
      } | null;
      if (input?.repository !== env.GITHUB_REPO || !isWorkspaceId(input.requestId))
        return json({ error: "Confirm the exact repository and supply a UUID request ID" }, 400);
      const session = env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
      const reset = await session.resetRepository(env.GITHUB_REPO, input.requestId);
      return reset
        ? json({ reset: true }, 200, { "Cache-Control": "no-store" })
        : json({ error: "Another repository reset is in progress" }, 409);
    }

    // A bot template's preview, by the link a bot shares (src/templates.ts): everything the template holds, which is
    // everything an import would add, behind the same sign-in as every other route.
    const templateMatch = /^\/api\/templates\/([^/]+)$/u.exec(url.pathname);
    if (templateMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      const template = await templatePreview(templateStore(env), templateMatch[1]!);
      if (template === undefined) return json({ error: "No template has this code" }, 404);
      return json({ code: templateMatch[1], template }, 200);
    }
    // Lets the chat name a signed-in person without asking: the part of their Access email before the @.
    if (url.pathname === "/api/identity") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      const username = normalizeUsername(authorization.email?.split("@")[0] ?? "");
      if (username === "") return json({ error: "No signed-in identity" }, 404);
      return json({ username }, 200);
    }

    // Mints a device token for a client that cannot sign in through Access. Only an Access sign-in may mint one, so a
    // device token cannot renew itself. The answer carries the token, its id in the person's devices, and its expiry.
    if (url.pathname === "/api/tokens") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      if (env.PERSON_TOKEN_SECRET === undefined || env.PERSON_TOKEN_SECRET === "") {
        return json({ error: "Device tokens are not enabled" }, 404);
      }
      if (authorization.via !== "access" || authorization.email === undefined) {
        return json({ error: "Only a signed-in person can create a device token" }, 403);
      }
      // An optional `{"label": "Work laptop"}` names the device in the person's list.
      const input: unknown = await verified.json().catch(() => null);
      const issued = await issuePersonToken(
        { PERSON_TOKEN_SECRET: env.PERSON_TOKEN_SECRET, SESSION_INDEX: env.SESSION_INDEX },
        authorization.email,
        Math.floor(Date.now() / 1000),
        typeof input === "object" && input !== null && "label" in input ? input.label : undefined,
      );
      return json(issued, 200, { "Cache-Control": "no-store" });
    }

    // The laptop connector itself, which the CLI and the Mac app run (src/laptop/connector.mjs).
    if (url.pathname === LAPTOP_CONNECTOR_PATH) return connectorScript(request);

    // The device tokens a person holds, listed and revoked one by one (src/device-routes.ts).
    const devices = devicesRoute.exec(url.pathname);
    if (devices !== null) {
      if (env.PERSON_TOKEN_SECRET === undefined || env.PERSON_TOKEN_SECRET === "") {
        return json({ error: "Device tokens are not enabled" }, 404);
      }
      return devicesApi(verified, env, authorization, devices[1]);
    }

    // A person's own machine, connected as a computer of the repository's workspace (ADR 0003).
    if (url.pathname === `/api/sessions/${REPO_SESSION_ID}/laptop`) {
      if (env.GITHUB_REPO === "") return json({ error: "No such session" }, 404);
      return laptopRoute(request, authorization, () =>
        env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)).fetch(verified),
      );
    }
    const sessionMatch = sessionSocketRoute.exec(url.pathname);
    if (sessionMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }
      if (sessionMatch[1] !== REPO_SESSION_ID || env.GITHUB_REPO === "") {
        return json({ error: "No such session" }, 404);
      }
      await sessionIndex(env).touch(REPO_SESSION_ID, Date.now());
      return env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)).fetch(verified);
    }

    return (
      (await workspaceSessionRoute(
        verified,
        env,
        authorization,
        { kind: "repository", repository: env.GITHUB_REPO },
        url.pathname.slice("/api/".length),
        json,
      )) ?? json({ error: "Not found" }, 404)
    );
  },

  /** Mail to a workspace's address, from Cloudflare Email Routing: see src/email-route.ts. */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await routeEmail(message, env);
  },
} satisfies ExportedHandler<Env>;
