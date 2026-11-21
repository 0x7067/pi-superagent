import { isInstanceRoute, sharedInstances } from "./instances.ts";
import { authorize, issuePersonToken, withVerifiedIdentity } from "./auth.ts";
import { REPO_SESSION_ID, repoSessionName } from "./workspaces.ts";
import { sessionIndex } from "./session-index.ts";
import { normalizeUsername } from "./identity.ts";
import { ROOT_CONVERSATION_ID } from "./protocol.ts";
import { hookRoute, triggerApi, triggerCall } from "./trigger-routes.ts";
import { workspaceApi, workspaceRoute } from "./workspace-routes.ts";

export { Session } from "./session.ts";
export { SessionIndex } from "./session-index.ts";
// The sandboxes (LinuxSandbox, NimbusSession) are another Worker: src/sandboxes.ts.

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;
const triggersRoute = /^\/api\/triggers(?:\/([^/]+))?\/?$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // A trigger's caller presents its bearer key, never an Access sign-in: Access must let this path through, as it
    // does the webhooks below. It serves the repository's workspace and, with `?instance=`, a shared instance's.
    const hook = hookRoute.exec(url.pathname);
    if (hook !== null) return triggerCall(request, env, hook[1]!);

    if (env.SHARED_INSTANCES === "true") {
      if (url.pathname === "/" && request.method === "GET")
        return new Response(null, { status: 303, headers: { Location: "/setup" } });
      if (env.GITHUB_REPO === "" || isInstanceRoute(url)) return sharedInstances(request, env);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    // Every chat route spends model credits: only Cloudflare Access users and the admin token get through.
    const authorization = await authorize(request, env);
    if (!authorization.ok) return json({ error: authorization.reason }, 401);
    const verified = withVerifiedIdentity(request, authorization);

    // The workspaces a person creates, which serve no repository: listed, created and reached under their own path.
    const workspace = workspaceRoute.exec(url.pathname);
    if (workspace !== null) return workspaceApi(request, env, authorization, workspace);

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
            url: `/chat/${ROOT_CONVERSATION_ID}`,
          })),
          version,
        },
        200,
      );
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
    // device token cannot renew itself.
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
      const issued = await issuePersonToken(
        env.PERSON_TOKEN_SECRET,
        authorization.email,
        Math.floor(Date.now() / 1000),
      );
      return json(issued, 200, { "Cache-Control": "no-store" });
    }

    /**
     * The session's config override: `.pi/superagent.yml`'s own keys, kept in the session so a person can repair a
     * file they cannot commit. Read by the app's config screen, written by an admitted person or the admin token.
     */
    if (url.pathname === "/api/config") {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      const session = env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
      // The name the override shows as its author: the signed-in person, or the token that wrote it.
      const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";
      const body = request.method === "PUT" ? await verified.text() : "";
      if (request.method === "GET") {
        return json(await session.configView(), 200);
      }
      if (request.method === "DELETE") {
        return json(await session.clearConfigOverride(by), 200);
      }
      if (request.method === "PUT") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof (parsed as { text?: unknown }).text !== "string"
        ) {
          return json({ error: "the override needs a text document" }, 400);
        }
        const result = await session.setConfigOverride({
          text: (parsed as { text: string }).text,
          by,
        });
        return json(result, result.ok ? 200 : 400);
      }
      return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
    }

    // The workspace's event triggers, as a person manages them: list, make (the key is answered once) and delete.
    const triggers = triggersRoute.exec(url.pathname);
    if (triggers !== null) {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";
      return triggerApi(
        verified,
        env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)),
        by,
        triggers[1],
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

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
