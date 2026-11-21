import { isInstanceRoute, sharedInstances } from "./instances.ts";
import { authorize, issuePersonToken, withVerifiedIdentity } from "./auth.ts";
import {
  closeFingerprint,
  parseEvent,
  REPO_SESSION_ID,
  repoSessionName,
  verifySignature,
} from "./github/webhook.ts";
import { parseSlackEvent, verifySlackSignature } from "./slack/events.ts";
import { sessionIndex, templateStore } from "./session-index.ts";
import { templatePreview } from "./templates.ts";
import { normalizeUsername } from "./identity.ts";
import { spendRoute } from "./spend-route.ts";
import { ROOT_CONVERSATION_ID } from "./protocol.ts";
import { hookRoute, triggerApi, triggerCall } from "./trigger-routes.ts";
import { grantRedirect, PAGE_ROUTE, servePage } from "./pages-route.ts";
import { BROWSER_PATH, browserRoute } from "./browser.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import { routeEmail } from "./email-route.ts";
import { voiceNoteRoute } from "./voice-route.ts";
import { appsApi, appsRoute } from "./workspace-apps.ts";

export { Session } from "./session.ts";
export { SessionIndex } from "./session-index.ts";
// The sandboxes (LinuxSandbox, NimbusSession) are another Worker: src/sandboxes.ts.

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;
const triggersRoute = /^\/api\/triggers(?:\/([^/]+))?\/?$/;
/** The served repository's workspace browser: its take-over page, screen and recovery (src/browser.ts). */
const browserPrefix = `/api/${BROWSER_PATH}`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // A trigger's caller presents its bearer key, never an Access sign-in: Access must let this path through, as it
    // does the webhooks below. It serves the repository's workspace and, with `?instance=`, a shared instance's.
    const hook = hookRoute.exec(url.pathname);
    if (hook !== null) return triggerCall(request, env, hook[1]!);
    // A published page's link opens it by itself: a share token or a grant, never the app's sign-in.
    const page = PAGE_ROUTE.exec(url.pathname);
    if (page !== null) return servePage(request, env, page);

    if (env.SHARED_INSTANCES === "true") {
      if (url.pathname === "/" && request.method === "GET")
        return new Response(null, { status: 303, headers: { Location: "/setup" } });
      if (env.GITHUB_REPO === "" || isInstanceRoute(url)) return sharedInstances(request, env);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    // GitHub signs its deliveries; Cloudflare Access must let this one path through.
    if (url.pathname === "/api/github/webhook") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const body = await request.text();
      const signed = await verifySignature(
        body,
        request.headers.get("X-Hub-Signature-256"),
        env.GITHUB_WEBHOOK_SECRET ?? "",
      );
      if (!signed) return json({ error: "invalid signature" }, 401);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json({ error: "invalid JSON" }, 400);
      }
      const event = parseEvent(request.headers.get("X-GitHub-Event"), payload);
      if (event.kind === "ignored") return json({ result: `ignored: ${event.reason}` }, 200);
      // One session per repository holds its work items.
      const session = env.SESSIONS.getByName(repoSessionName(event.repo));
      const verified =
        event.kind === "closed"
          ? { ...event, closed: { ...event.closed, delivery: await closeFingerprint(body) } }
          : event;
      return json(await session.github(verified), 200);
    }

    // Slack signs its events too; the same Access bypass applies to this path.
    if (url.pathname === "/api/slack/events") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const body = await request.text();
      const signed = await verifySlackSignature({
        secret: env.SLACK_SIGNING_SECRET ?? "",
        body,
        timestamp: request.headers.get("X-Slack-Request-Timestamp"),
        signature: request.headers.get("X-Slack-Signature"),
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      if (!signed) return json({ error: "invalid signature" }, 401);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json({ error: "invalid JSON" }, 400);
      }
      const event = parseSlackEvent(payload);
      if (event.kind === "challenge") return json({ challenge: event.challenge }, 200);
      if (event.kind === "ignored") return json({ result: `ignored: ${event.reason}` }, 200);
      const session = env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
      // Answered once the event is durably claimed and queued (the work's run is not awaited). A failure before
      // that answers 500, so Slack redelivers; the claim makes the redelivery safe.
      try {
        return json(await session.slack(event), 200);
      } catch (error) {
        console.error(
          JSON.stringify({
            message: "Slack event failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return json({ error: "event not taken" }, 500);
      }
    }

    // Every chat route spends model credits: only Cloudflare Access users and the admin token get through.
    const authorization = await authorize(request, env);
    if (!authorization.ok) return json({ error: authorization.reason }, 401);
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
            url: `/chat/${ROOT_CONVERSATION_ID}`,
          })),
          version,
        },
        200,
      );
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
    if (url.pathname === browserPrefix.slice(0, -1))
      return new Response(null, { status: 308, headers: { Location: browserPrefix } });
    if (url.pathname.startsWith(browserPrefix)) {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      // Access adds its assertion to a request another site's page makes with a person's cookie, too: what changes
      // the browser, and its stream, answer only this origin's own page. A token is never sent by a browser on its own.
      if (
        authorization.via === "access" &&
        (request.method !== "GET" ||
          request.headers.get("Upgrade")?.toLowerCase() === "websocket") &&
        request.headers.get("Origin") !== url.origin
      )
        return json({ error: "Cross-origin request" }, 403);
      return browserRoute(
        verified,
        env.BROWSER as DurableObjectNamespace<BrowserComputer>,
        env.SESSIONS.idFromName(repoSessionName(env.GITHUB_REPO)).toString(),
        url.pathname.slice(browserPrefix.length),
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

    /**
     * The workspace's weekly pool of model spend: `GET` reads the week's spend, the pool and its reset; `PUT`
     * `{"usd": 50}` sets the pool and `DELETE` clears it. Written by an admitted person or the admin token.
     */
    if (url.pathname === "/api/spend") {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      const session = env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
      const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";
      return spendRoute(request.method, () => verified.text(), session, by, json);
    }

    // A Library item the signed-in person opens: the grant that shows it, good for a few hours.
    const pageItem = /^\/api\/pages\/([^/]+)\/?$/u.exec(url.pathname)?.[1];
    if (pageItem !== undefined) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      return grantRedirect(
        await env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)).pageGrant(pageItem),
      );
    }

    // A voice note a person recorded: its bytes come over HTTP, as no socket frame should carry them.
    if (url.pathname === "/api/voice-notes") {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      return voiceNoteRoute(
        verified,
        env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)),
        normalizeUsername(authorization.email?.split("@")[0] ?? "") || "Guest",
      );
    }

    // The workspace's connected apps, MCP servers and vault, and the answers to its Secure Forms, as a person manages
    // them in Settings. A credential arrives here over HTTPS and leaves the Session only sealed.
    const apps = appsRoute.exec(url.pathname);
    if (apps !== null) {
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || "the admin token";
      return appsApi(
        verified,
        env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)),
        by,
        apps[1] ?? "",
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

  /** Mail to a workspace's address, from Cloudflare Email Routing: see src/email-route.ts. */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await routeEmail(message, env);
  },
} satisfies ExportedHandler<Env>;
