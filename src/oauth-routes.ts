import {
  type Callback,
  type CallbackOutcome,
  CLIENT_DOCUMENT_PATH,
  clientDocument,
  COOKIE_PREFIX,
  selectorOf,
  SIGN_IN_MS,
  type WorkspaceSelector,
} from "./oauth.ts";
import { type HookEnv, workspaceSession } from "./trigger-routes.ts";

/**
 * The public half of a sign-in (docs/adr/0002-connectors.md, "Why `/api/hooks`"): three paths under `/api/hooks/oauth`,
 * which Cloudflare Access already lets through, as it does a webhook's. The providers' redirect URI must be one fixed
 * URL per deployment, and the browser that finishes a sign-in (the system browser of the native apps) may carry no
 * Access cookie. Each route's only credential is its own: the start link's random id, and the callback's one-time
 * `state` with the cookie the start link set in that browser. `oauth` is reserved among hook names beside `slack`.
 *
 * - `GET /api/hooks/oauth/client.json`: this deployment's client ID metadata document, public by the owner's choice.
 * - `GET /api/hooks/oauth/start/<sign-in>`: binds the browser to the sign-in and sends it to the provider.
 * - `GET /api/hooks/oauth/callback`: where the provider sends the browser back.
 */

export const oauthRoute = /^\/api\/hooks\/oauth\/(client\.json|callback|start\/([^/]+))\/?$/u;

/** What the routes reach of a workspace's Session. */
export type OAuthSession = {
  oauthStart(
    id: string,
  ): Promise<
    | { readonly location: string; readonly cookie: string; readonly name: string }
    | { readonly error: string }
  >;
  oauthCallback(callback: Callback): Promise<CallbackOutcome>;
};

/** The headers every page of a sign-in carries: the code and state in its URL go nowhere, and nothing keeps it. */
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
};

const escape = (text: string): string =>
  text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);

/** The page a sign-in's browser lands on: one heading and one line, in the app's quiet style. */
export function signInPage(title: string, line: string, status = 200): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{max-width:28rem;padding:24px}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0;font-size:15px;opacity:.75;line-height:1.45}
</style></head><body><main><h1>${escape(title)}</h1><p>${escape(line)}</p></main></body></html>`;
  return new Response(body, { status, headers: PAGE_HEADERS });
}

/** The sign-in cookies a request carries, by name. */
export function signInCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at === -1) continue;
    const name = part.slice(0, at).trim();
    if (name.startsWith(COOKIE_PREFIX)) cookies[name] = part.slice(at + 1).trim();
  }
  return cookies;
}

/** The answer to one of the three routes. `find` is the workspace lookup; tests pass their own Session. */
export async function oauthCall(
  request: Request,
  env: HookEnv,
  match: RegExpExecArray,
  find: (selector: WorkspaceSelector) => Promise<OAuthSession | undefined> = (selector) =>
    workspaceSession(env, selector) as Promise<OAuthSession | undefined>,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  const url = new URL(request.url);
  if (match[1] === "client.json")
    return Response.json(clientDocument(url.origin), {
      headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
    });
  const startId = match[2];
  if (startId !== undefined) {
    const selector = selectorOf(startId);
    const session = selector === undefined ? undefined : await find(selector);
    if (session === undefined)
      return signInPage(
        "Sign-in not found",
        "This sign-in link is not one of this deployment's.",
        404,
      );
    const opened = await session.oauthStart(startId);
    if ("error" in opened) return signInPage("Sign-in expired", opened.error, 410);
    return new Response(null, {
      status: 302,
      headers: {
        Location: opened.location,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `${opened.name}=${opened.cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SIGN_IN_MS / 1000}`,
      },
    });
  }
  const params = url.searchParams;
  const state = params.get("state") ?? "";
  const selector = selectorOf(state);
  const session = selector === undefined ? undefined : await find(selector);
  if (session === undefined)
    return signInPage("Sign-in not found", "This sign-in is not one this deployment started.", 400);
  const optional = (key: string, name: string) => {
    const value = params.get(name);
    return value === null ? {} : { [key]: value };
  };
  const outcome = await session.oauthCallback({
    state,
    ...optional("code", "code"),
    ...optional("iss", "iss"),
    ...optional("error", "error"),
    ...optional("errorDescription", "error_description"),
    cookies: signInCookies(request.headers.get("Cookie")),
  });
  if (outcome.kind === "connected")
    return signInPage(
      `Connected to ${outcome.title}`,
      `Connected to ${outcome.title}${outcome.who === "" ? "" : ` as ${outcome.who}`}; you can close this tab.`,
    );
  return signInPage(
    outcome.title === undefined ? "Sign-in did not finish" : `${outcome.title} did not connect`,
    outcome.error,
    400,
  );
}

/** The client ID metadata document's path, for a test or a check. */
export { CLIENT_DOCUMENT_PATH };
