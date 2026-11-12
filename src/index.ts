import { authorize } from "./auth.ts";
import { parseEvent, verifySignature } from "./github/webhook.ts";

export { Session } from "./session.ts";
export { LinuxSandbox } from "./sandbox/linux.ts";
// The container of a Linux sandbox reaches its workspace through this entrypoint.
export { WorkspaceProxy } from "@cloudflare/computer";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
      const session = env.SESSIONS.getByName(`repo:${event.repo.toLowerCase()}`);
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

    const sessionMatch = sessionSocketRoute.exec(url.pathname);
    if (sessionMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }
      return env.SESSIONS.getByName(sessionMatch[1]).fetch(request);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
