import { authorize } from "./auth.ts";
import { parseEvent, repoSessionName, verifySignature } from "./github/webhook.ts";
import { normalizeUsername } from "./identity.ts";

export { Session } from "./session.ts";
export { LinuxSandbox } from "./sandbox/linux.ts";
// The container of a Linux sandbox reaches its workspace through this entrypoint.
export { WorkspaceProxy } from "@cloudflare/computer";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;
/**
 * Session id the chat uses for the served repository's session. That session's real name holds a slash, which a
 * path segment cannot carry.
 */
const REPO_SESSION_ID = "repo";

/** `Env` types each var as the literal in wrangler.jsonc; a deployment sets the repository it serves. */
type WorkerEnv = Omit<Env, "GITHUB_REPO"> & { readonly GITHUB_REPO: string };

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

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
      return json(await session.github(event), 200);
    }

    // Every chat route spends model credits: only Cloudflare Access users and the admin token get through.
    const authorization = await authorize(request, env);
    if (!authorization.ok) return json({ error: authorization.reason }, 401);

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const sessionId = crypto.randomUUID();
      return json({ sessionId, url: `/sessions/${sessionId}` }, 201);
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

    // Lets the chat offer the repository's session, where its GitHub work items run.
    if (url.pathname === "/api/repository") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      return json({ repo: env.GITHUB_REPO, url: `/sessions/${REPO_SESSION_ID}` }, 200);
    }

    const sessionMatch = sessionSocketRoute.exec(url.pathname);
    if (sessionMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }
      if (sessionMatch[1] !== REPO_SESSION_ID) {
        return env.SESSIONS.getByName(sessionMatch[1]).fetch(request);
      }
      if (env.GITHUB_REPO === "") return json({ error: "No repository is served" }, 404);
      return env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO)).fetch(request);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
