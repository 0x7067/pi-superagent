import {
  authorize,
  IDENTITY_HEADER,
  withVerifiedIdentity,
  type AuthEnv,
  type Authorization,
} from "./auth.ts";
import { configureGitHub, githubStatus } from "./instance-github.ts";
import { sessionIndex } from "./session-index.ts";
import {
  closeFingerprint,
  parseEvent,
  verifySignature,
  REPO_SESSION_ID,
} from "./github/webhook.ts";
import { instanceDirectoryPage, instanceSetupPage } from "./onboarding-view.ts";
import { normalizeUsername } from "./identity.ts";
import { triggerApi } from "./trigger-routes.ts";
import { spendRoute } from "./spend-route.ts";
import { grantRedirect } from "./pages.ts";
import { BROWSER_PATH, browserRoute } from "./browser.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import { voiceNoteRoute } from "./voice-route.ts";
import { appsApi } from "./workspace-apps.ts";

export type InstanceId = string & { readonly __brand: "InstanceId" };
export type InstanceOwner = string & { readonly __brand: "InstanceOwner" };

export type InstanceSummary = {
  readonly id: InstanceId;
  readonly createdAt: number;
};

export function isInstanceId(value: unknown): value is InstanceId {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}

function isOwnerSubject(value: string | undefined): value is InstanceOwner {
  return value !== undefined && value.length > 0 && value.length <= 256;
}

function ravnOwner(authorization: Authorization): InstanceOwner | undefined {
  if (!authorization.ok || authorization.via !== "access") return undefined;
  if (!/^[^@\s]+@ravn\.co$/iu.test(authorization.email ?? "")) return undefined;
  return isOwnerSubject(authorization.subject) ? authorization.subject : undefined;
}

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

type SharedEnv = AuthEnv &
  Pick<Env, "SESSION_INDEX" | "SESSIONS" | "VERSION" | "GITHUB_REPO" | "BROWSER">;

const setupRoute = /^\/setup(?:\/([^/]+))?\/?$/u;
const instanceRoute = /^\/api\/instances(?:\/([^/]+)(?:\/(.+))?)?\/?$/u;
const githubWebhookPath = "/api/github/webhook";

/** An instance delivery has its own App signature; deliveries without the selector belong to the existing bot. */
export const isInstanceRoute = (url: URL): boolean =>
  setupRoute.test(url.pathname) ||
  instanceRoute.test(url.pathname) ||
  (url.pathname === githubWebhookPath && url.searchParams.has("instance"));

const namePrefix = "instance:";
const sessionName = (id: InstanceId) => namePrefix + id;
export const instanceSessionName = sessionName;
export function instanceFromSessionName(name?: string): InstanceId | undefined {
  const id = name?.startsWith(namePrefix) ? name.slice(namePrefix.length) : undefined;
  return isInstanceId(id) ? id : undefined;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.entries(value).find(([name]) => name === key)?.[1]
    : undefined;
}

async function instanceWebhook(
  request: Request,
  env: SharedEnv,
  id: InstanceId,
): Promise<Response> {
  if (request.method !== "POST")
    return reply({ error: "Method not allowed" }, 405, { Allow: "POST" });
  const store = sessionIndex(env, id);
  const github = await store.instanceGitHub();
  if (github === undefined) return reply({ error: "Invalid signature" }, 401);
  const raw = await request.text();
  if (
    !(await verifySignature(
      raw,
      request.headers.get("X-Hub-Signature-256"),
      github.app.webhookSecret,
    ))
  )
    return reply({ error: "Invalid signature" }, 401);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply({ error: "Invalid delivery" }, 400);
  }
  if (request.headers.get("X-GitHub-Event") === "ping") return reply({ result: "connected" }, 200);
  if (
    field(field(body, "installation"), "id") !== github.installation ||
    field(field(body, "repository"), "id") !== github.repository.id ||
    (await store.setupResult()) === undefined
  )
    return reply({ result: "ignored: repository is not connected" }, 200);
  const event = parseEvent(request.headers.get("X-GitHub-Event"), body);
  if (event.kind === "ignored") return reply({ result: `ignored: ${event.reason}` }, 200);
  if (event.repo.toLowerCase() !== github.repository.name.toLowerCase())
    return reply({ result: "ignored: repository name has changed" }, 200);
  const verified =
    event.kind !== "closed"
      ? event
      : { ...event, closed: { ...event.closed, delivery: await closeFingerprint(raw) } };
  return reply(await env.SESSIONS.getByName(sessionName(id)).github(verified), 200);
}

export async function sharedInstances(request: Request, env: SharedEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const page = setupRoute.exec(path);
  const match = instanceRoute.exec(path);
  const id = match?.[1] ?? page?.[1];
  const collection = path === "/api/instances" || path === "/api/instances/";
  if (path === githubWebhookPath) {
    const target = url.searchParams.get("instance");
    return isInstanceId(target)
      ? instanceWebhook(request, env, target)
      : reply({ error: "Invalid signature" }, 401);
  }
  if (!collection && match === null && page === null) return reply({ error: "Not found" }, 404);

  const authorization = await authorize(request, env);
  if (!authorization.ok) return reply({ error: authorization.reason }, 401);
  const owner = ravnOwner(authorization);
  if (owner === undefined) return reply({ error: "Sign in with your Ravn account" }, 403);

  const directory = env.SESSION_INDEX.getByName("instance-directory");
  if (page !== null && id === undefined && request.method === "GET") return instanceDirectoryPage();
  if (collection) {
    if (request.method === "GET")
      return reply(
        {
          ...(env.GITHUB_REPO === ""
            ? {}
            : { repository: { name: env.GITHUB_REPO, url: "/chat/1" } }),
          instances: await directory.listInstances(owner),
        },
        200,
      );
    if (request.method !== "POST")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
    if (request.headers.get("Origin") !== url.origin)
      return reply({ error: "Cross-origin request" }, 403);
    const input: unknown = await request.json().catch(() => null);
    if (
      typeof input !== "object" ||
      input === null ||
      !("id" in input) ||
      !isInstanceId(input.id)
    ) {
      return reply({ error: "An instance ID is required" }, 400);
    }
    const instance = await directory.createInstance(owner, input.id, Date.now());
    return instance === undefined
      ? reply({ error: "Instance ID is unavailable" }, 409)
      : reply({ instance }, 200);
  }

  if (!isInstanceId(id)) return reply({ error: "Not found" }, 404);
  const instance = await directory.ownedInstance(owner, id);
  if (instance === undefined) return reply({ error: "Not found" }, 404);
  if (page !== null && request.method === "GET") return instanceSetupPage(id);
  const operation = match?.[2];
  const store = sessionIndex(env, id);
  const changing = request.method !== "GET";
  if (
    (changing || request.headers.get("Upgrade")?.toLowerCase() === "websocket") &&
    request.headers.get("Origin") !== url.origin
  )
    return reply({ error: "Cross-origin request" }, 403);
  // The instance's browser: its owner watches the screen and takes it over (src/browser.ts).
  if (operation === BROWSER_PATH.slice(0, -1))
    return new Response(null, { status: 308, headers: { Location: `${url.pathname}/` } });
  if (operation?.startsWith(BROWSER_PATH)) {
    return browserRoute(
      request,
      env.BROWSER as DurableObjectNamespace<BrowserComputer>,
      env.SESSIONS.idFromName(sessionName(id)).toString(),
      operation.slice(BROWSER_PATH.length),
    );
  }
  if (operation?.startsWith("github/")) {
    return configureGitHub(request, store, id, operation.slice(7), env.GITHUB_REPO);
  }
  if (operation === "setup" && request.method === "GET") {
    const [setup, finished] = await Promise.all([store.githubSetup(), store.setupResult()]);
    return reply({ github: githubStatus(setup), finished: finished ?? null }, 200);
  }
  if (operation === "providers" && request.method === "GET") {
    const [providers, credentials] = await Promise.all([
      store.inferenceProviders(),
      store.inferenceCredentials(),
    ]);
    const connected = new Set(credentials.map(({ providerId }) => providerId));
    return reply(
      {
        providers: providers.map((provider) => ({
          ...provider,
          connected: connected.has(provider.id),
        })),
      },
      200,
    );
  }
  if (operation === "models" && request.method === "GET") {
    const provider = url.searchParams.get("provider") ?? "";
    const providers = await store.inferenceProviders();
    if (!providers.some(({ id }) => id === provider))
      return reply({ error: "Provider not found" }, 404);
    return reply({ models: await store.availableModels(provider) }, 200);
  }
  if ((operation === "login/start" || operation === "login/answer") && request.method === "POST") {
    const data: unknown = await request.json().catch(() => null);
    const body =
      operation === "login/start"
        ? { id, provider: field(data, "provider"), method: field(data, "method") }
        : data;
    return store.fetch(`https://inference.invalid/${operation.slice(6)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  if (operation === "finish" && request.method === "POST") {
    const input: unknown = await request.json().catch(() => null);
    const provider = field(input, "provider");
    const modelId = field(input, "modelId");
    if (
      typeof provider !== "string" ||
      provider.length > 100 ||
      typeof modelId !== "string" ||
      modelId.length > 256
    )
      return reply({ error: "Choose an inference model" }, 400);
    const result = await store.finishInstance({ provider, modelId }, id);
    return result.ok ? reply(result.result, 200) : reply({ error: result.message }, 409);
  }
  // The instance's config override: the same escape hatch the single-repository Worker serves, per instance.
  if (
    operation === "config" &&
    (request.method === "GET" || request.method === "PUT" || request.method === "DELETE")
  ) {
    const github = await store.instanceGitHub();
    if (github === undefined) return reply({ error: "Finish setup to open chat" }, 404);
    const session = env.SESSIONS.getByName(sessionName(id));
    // Who the line names: the person signed in, or the instance's own account when a token wrote it.
    const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || github.login;
    if (request.method === "GET") return reply(await session.configView(), 200);
    if (request.method === "DELETE") return reply(await session.clearConfigOverride(by), 200);
    const input: unknown = await request.json().catch(() => null);
    if (typeof input !== "object" || input === null || !("text" in input)) {
      return reply({ error: "the override needs a text document" }, 400);
    }
    if (typeof input.text !== "string")
      return reply({ error: "the override needs a text document" }, 400);
    const result = await session.setConfigOverride({ text: input.text, by });
    return reply(result, result.ok ? 200 : 400);
  }
  // The instance's event triggers, managed as the single-repository Worker's are.
  const triggers = /^triggers(?:\/([^/]+))?$/u.exec(operation ?? "");
  if (triggers !== null) {
    const github = await store.instanceGitHub();
    if (github === undefined || (await store.setupResult()) === undefined)
      return reply({ error: "Finish setup to open chat" }, 404);
    const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || github.login;
    return triggerApi(request, env.SESSIONS.getByName(sessionName(id)), by, triggers[1]);
  }

  // The instance's weekly pool of model spend, as the single-repository Worker serves it.
  if (operation === "spend") {
    const github = await store.instanceGitHub();
    if (github === undefined || (await store.setupResult()) === undefined)
      return reply({ error: "Finish setup to open chat" }, 404);
    const session = env.SESSIONS.getByName(sessionName(id));
    const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || github.login;
    return spendRoute(request.method, () => request.text(), session, by, reply);
  }

  // A voice note for the instance's session, as the single-repository Worker takes one.
  if (operation === "voice-notes") {
    const github = await store.instanceGitHub();
    if (github === undefined) return reply({ error: "Finish setup to open chat" }, 404);
    // Bound to the instance's own account, as its socket's prompts are.
    const verified = withVerifiedIdentity(request, authorization);
    verified.headers.set(IDENTITY_HEADER, github.login);
    return voiceNoteRoute(verified, env.SESSIONS.getByName(sessionName(id)), github.login);
  }

  // The instance's connected apps, MCP servers and vault, managed as the single-repository Worker's are.
  if (operation === "apps" || operation?.startsWith("apps/") === true) {
    const github = await store.instanceGitHub();
    if (github === undefined || (await store.setupResult()) === undefined)
      return reply({ error: "Finish setup to open chat" }, 404);
    const by = normalizeUsername(authorization.email?.split("@")[0] ?? "") || github.login;
    return appsApi(request, env.SESSIONS.getByName(sessionName(id)), by, operation.slice(4));
  }
  if (
    request.method === "GET" &&
    (operation === "sessions" || operation === "sessions/repo" || operation === "identity")
  ) {
    const [setup, github] = await Promise.all([store.setupResult(), store.instanceGitHub()]);
    if (setup === undefined || github === undefined)
      return reply({ error: "Finish setup to open chat" }, 404);
    if (operation === "identity") return reply({ username: github.login }, 200);
    if (operation === "sessions") {
      let sessions = await store.list(github.repository.name);
      if (sessions.length === 0) {
        await store.touch(REPO_SESSION_ID, Date.now());
        sessions = await store.list(github.repository.name);
      }
      return reply(
        {
          sessions: sessions.map((session) => ({
            ...session,
            title: session.title ?? github.repository.name,
            repo: github.repository.name,
            url: `/i/${id}/chat/1`,
          })),
          version: env.VERSION.tag ?? "",
        },
        200,
      );
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return reply({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    const headers = withVerifiedIdentity(request, authorization).headers;
    headers.set(IDENTITY_HEADER, github.login);
    const socketUrl = new URL(request.url);
    socketUrl.search = new URLSearchParams({
      username: normalizeUsername(url.searchParams.get("username") ?? "") || github.login,
    }).toString();
    return env.SESSIONS.getByName(sessionName(id)).fetch(new Request(socketUrl, { headers }));
  }
  // A Library item, opened by a signed-in owner: the grant that shows it on the public pages path.
  const pageItem = /^pages\/([^/]+)$/u.exec(operation ?? "")?.[1];
  if (pageItem !== undefined && request.method === "GET") {
    const github = await store.instanceGitHub();
    if (github === undefined) return reply({ error: "Finish setup to open chat" }, 404);
    return grantRedirect(await env.SESSIONS.getByName(sessionName(id)).pageGrant(pageItem));
  }
  if (operation !== undefined) return reply({ error: "Not found" }, 404);
  if (request.method !== "GET")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  return reply({ instance }, 200);
}
