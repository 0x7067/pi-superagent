/** A workspace with an app whose MCP server signs in with OAuth, and the provider behind it, for the apps suites. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { expect } from "vitest";
import { Apps, readApps } from "../src/apps.ts";
import type { CatalogEntry } from "../src/catalog.ts";
import {
  createConnectorExtension,
  type Credentials,
  readSigners,
  signingFetch,
} from "../src/connectors.ts";
import { createConnectExtension } from "../src/connect.ts";
import { mcpRegistry, mcpToolName, sdkMcpPort } from "../src/mcp.ts";
import {
  clientDocument,
  clientDocumentUrl,
  oauthTokens,
  openSignIn,
  SignIns,
} from "../src/oauth.ts";
import { oauthCall, oauthRoute } from "../src/oauth-routes.ts";
import { secretBox } from "../src/secrets.ts";
import {
  appsOperation,
  type AppsHost,
  completeSignIn,
  oauthHostOf,
} from "../src/workspace-apps.ts";

export const context = BACKGROUND_CONTEXT;
export const ORIGIN = "https://agent.example";
export const SERVER = "https://mcp.docs.example/mcp";
export const ISSUER = "https://auth.docs.example";
export const RESOURCE_METADATA =
  "https://mcp.docs.example/.well-known/oauth-protected-resource/mcp";
export const ADVERTISED_METADATA = "https://mcp.docs.example/discovery/metadata";

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

const s256 = async (verifier: string) =>
  base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

export type ProviderOptions = {
  /** Serves the protected resource metadata only at the URL the 401 names, not at a well-known path. */
  readonly advertisedMetadata?: boolean;
  /** Issues no refresh token: an access token works until it expires. */
  readonly noRefresh?: boolean;
  /** Whether the authorization server takes client ID metadata documents. */
  readonly cimd?: boolean;
  /** What it lists in `code_challenge_methods_supported`; absent, nothing. */
  readonly challengeMethods?: readonly string[] | null;
  /** The `iss` it puts on the redirect (RFC 9207); its own when absent. */
  readonly iss?: string;
  /** Seconds an access token lasts. */
  readonly expiresIn?: number;
  /** The person refuses at the provider's page. */
  readonly deny?: boolean;
};

/**
 * A hosted MCP server and its authorization server, as the MCP authorization spec has them: protected resource metadata
 * (RFC 9728) named in the 401's `WWW-Authenticate`, authorization server metadata (RFC 8414), dynamic client
 * registration (RFC 7591) or a client ID metadata document, the authorization code with PKCE S256 (RFC 7636), `iss` on
 * the redirect (RFC 9207), refresh tokens that rotate and are spent once used (OAuth 2.1), and revocation (RFC 7009).
 */
export function provider(options: ProviderOptions = {}, now: () => number) {
  const clients = new Map<string, { redirect_uris: string[]; application_type?: string }>();
  const codes = new Map<
    string,
    { client: string; challenge: string; redirect: string; resource: string | null }
  >();
  const access = new Map<string, { client: string; expires: number; who: string }>();
  const refresh = new Map<string, { client: string }>();
  const spent = new Set<string>();
  const seen = {
    registrations: [] as Record<string, unknown>[],
    documents: 0,
    authorizations: [] as URLSearchParams[],
    tokens: [] as URLSearchParams[],
    revoked: [] as URLSearchParams[],
    calls: [] as { method: string; authorization: string | null; args?: unknown }[],
  };
  let serial = 0;
  const issue = (client: string) => {
    serial++;
    const token = `at_${serial}_${"x".repeat(12)}`;
    const renewal = `rt_${serial}_${"y".repeat(12)}`;
    access.set(token, {
      client,
      expires: now() + (options.expiresIn ?? 3600) * 1000,
      who: "ana@example.com",
    });
    refresh.set(renewal, { client });
    return Response.json({
      access_token: token,
      token_type: "Bearer",
      expires_in: options.expiresIn ?? 3600,
      ...(options.noRefresh === true ? {} : { refresh_token: renewal }),
      scope: "read",
      id_token: `e30.${base64url(new TextEncoder().encode(JSON.stringify({ email: "ana@example.com" })))}.sig`,
    });
  };
  const oauthError = (error: string, status = 400) => Response.json({ error }, { status });
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin === ORIGIN && url.pathname === "/api/hooks/oauth/client.json") {
      seen.documents++;
      return Response.json(clientDocument(ORIGIN));
    }
    if (url.host === "mcp.docs.example") {
      const metadataPath =
        options.advertisedMetadata === true
          ? "/discovery/metadata"
          : "/.well-known/oauth-protected-resource/mcp";
      if (url.pathname === metadataPath)
        return Response.json({
          resource: SERVER,
          authorization_servers: [ISSUER],
          scopes_supported: ["read"],
        });
      if (url.pathname !== "/mcp") return new Response(null, { status: 404 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const authorization = request.headers.get("authorization");
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; arguments?: unknown };
      };
      seen.calls.push({
        method: message.method,
        authorization,
        ...(message.method === "tools/call" ? { args: message.params?.arguments } : {}),
      });
      const token = authorization?.replace(/^Bearer /u, "") ?? "";
      const grant = access.get(token);
      if (grant === undefined || grant.expires < now())
        return new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${options.advertisedMetadata === true ? ADVERTISED_METADATA : RESOURCE_METADATA}", scope="read"`,
          },
        });
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "docs", version: "1" },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "search",
                    description: "Search the docs",
                    inputSchema: {
                      type: "object",
                      properties: { query: { type: "string" } },
                      required: ["query"],
                    },
                  },
                ],
              }
            : { content: [{ type: "text", text: `searched as ${token}` }] };
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    }
    if (url.origin !== ISSUER) return new Response("not here", { status: 404 });
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        revocation_endpoint: `${ISSUER}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
        ...(options.challengeMethods === null
          ? {}
          : { code_challenge_methods_supported: options.challengeMethods ?? ["S256"] }),
        ...(options.cimd === true ? { client_id_metadata_document_supported: true } : {}),
      });
    if (url.pathname === "/register" && request.method === "POST") {
      const body = (await request.json()) as {
        redirect_uris: string[];
        application_type?: string;
      };
      seen.registrations.push(body);
      const id = `dcr_${seen.registrations.length}`;
      clients.set(id, body);
      return Response.json({ ...body, client_id: id, client_id_issued_at: 1 }, { status: 201 });
    }
    if (url.pathname === "/authorize") {
      const params = url.searchParams;
      seen.authorizations.push(params);
      const client = params.get("client_id") ?? "";
      const redirect = params.get("redirect_uri") ?? "";
      let allowed = clients.get(client)?.redirect_uris;
      // A client ID metadata document: the server fetches it from the client id, which is its URL.
      if (allowed === undefined && client.startsWith("https://")) {
        const document = (await fetch(new Request(client))).json() as Promise<{
          client_id: string;
          redirect_uris: string[];
        }>;
        const read = await document;
        if (read.client_id === client) allowed = read.redirect_uris;
      }
      if (allowed === undefined || !allowed.includes(redirect))
        return oauthError("invalid_request");
      if (params.get("code_challenge_method") !== "S256" || params.get("response_type") !== "code")
        return oauthError("invalid_request");
      const back = new URL(redirect);
      back.searchParams.set("state", params.get("state") ?? "");
      back.searchParams.set("iss", options.iss ?? ISSUER);
      if (options.deny === true) {
        back.searchParams.set("error", "access_denied");
        back.searchParams.set("error_description", "The person declined");
      } else {
        const code = `code_${codes.size + 1}`;
        codes.set(code, {
          client,
          challenge: params.get("code_challenge") ?? "",
          redirect,
          resource: params.get("resource"),
        });
        back.searchParams.set("code", code);
      }
      return new Response(null, { status: 302, headers: { Location: back.href } });
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      seen.tokens.push(form);
      if (form.get("grant_type") === "authorization_code") {
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (
          code === undefined ||
          code.client !== form.get("client_id") ||
          code.redirect !== form.get("redirect_uri") ||
          code.resource !== form.get("resource") ||
          code.challenge !== (await s256(form.get("code_verifier") ?? ""))
        )
          return oauthError("invalid_grant");
        return issue(code.client);
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        const grant = refresh.get(token);
        if (grant === undefined || spent.has(token)) return oauthError("invalid_grant");
        // A rotating refresh token works once.
        spent.add(token);
        return issue(grant.client);
      }
      return oauthError("unsupported_grant_type");
    }
    if (url.pathname === "/revoke" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      seen.revoked.push(form);
      const token = form.get("token") ?? "";
      access.delete(token);
      if (refresh.has(token)) spent.add(token);
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
  return {
    fetch,
    seen,
    /** Ends every refresh token: the grant was revoked at the provider. */
    revokeAll: () => {
      for (const token of refresh.keys()) spent.add(token);
      access.clear();
    },
  };
}

export const DOCS: CatalogEntry = {
  id: "docs",
  title: "Docs",
  line: "Search the documentation",
  category: "Engineering",
  site: "https://docs.example",
  accounts: "many",
  verified: "2026-11-21",
  connect: { kind: "mcp", url: SERVER },
};

/** A workspace with the Docs app in its catalog, its MCP client signed by the Session, and the provider above. */
export async function workspace(options: ProviderOptions = {}) {
  // The clock sign-ins and tokens expire by, which a test moves.
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const network = provider(options, now);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const box = secretBox("test-secrets-key", "workspace-1");
  const catalog = [DOCS];
  const registry = createRegistry();
  let harness: Harness | undefined;
  const reader = {
    commit: ((work, ctx) => harness!.commit(work, ctx)) as Harness["commit"],
    snapshot: ((token: never, ctx: never) => harness!.snapshot(token, ctx)) as Harness["snapshot"],
  };
  const tokens = oauthTokens({ harness: reader, box, catalog, fetch: network.fetch, now, context });
  const credentials: Credentials = { box, tokens };
  const connectors = createConnectorExtension({
    box: () => box,
    tokens: () => tokens,
    catalog,
    fetch: network.fetch,
  });
  registry.install(connectors.extension);
  // The tools a bot connects apps with, reaching this workspace's apps as the Session's do.
  let host: AppsHost | undefined;
  const connect = createConnectExtension({ apps: () => host, catalog });
  registry.install(connect.extension);
  const toolSearch = createToolSearchExtension();
  registry.install(toolSearch);
  const mcpFetch = (account?: string, sent?: Set<string>) =>
    signingFetch(
      async () => readSigners(harness!, context, catalog),
      credentials,
      network.fetch,
      account,
      sent,
    );
  const port = sdkMcpPort(mcpFetch(), mcpFetch);
  const mcp = mcpRegistry(registry, () => port);
  harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context);
  await root.configure(
    {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [connectors.extension, connect.extension, toolSearch, mcp.extension()],
      tools: [...connectors.tools, ...connect.tools, ...(toolSearch.tools ?? [])],
    },
    context,
  );
  host = {
    harness,
    secrets: box,
    catalog,
    mcp,
    mcpPort: () => port,
    bots: async () => [root.id],
    slackUrl: () => `${ORIGIN}/api/hooks/slack`,
    fetch: network.fetch,
    selector: { kind: "repo" },
    origin: () => ORIGIN,
    now,
    context,
  };
  /** The routes as the Worker serves them, reaching this workspace. */
  const route = (request: Request) => {
    const match = oauthRoute.exec(new URL(request.url).pathname);
    if (match === null) throw new Error(`not an oauth route: ${request.url}`);
    return oauthCall(
      request,
      { SESSIONS: undefined, SESSION_INDEX: undefined, GITHUB_REPO: "o/r" } as never,
      match,
      async (selector) =>
        selector.kind === "repo"
          ? {
              oauthStart: (id: string) => openSignIn(oauthHostOf(host), id),
              oauthCallback: (callback) => completeSignIn(host, callback),
            }
          : undefined,
    );
  };
  /**
   * The person's browser: opens the start link, follows the provider's page (the person signs in there), and lands on
   * the callback with the cookie the start link set. Answers the page it ends on, and the callback URL.
   */
  const browse = async (startUrl: string, cookieJar = true) => {
    const started = await route(new Request(startUrl));
    expect(started.status).toBe(302);
    const cookie = (started.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const authorize = await network.fetch(new Request(started.headers.get("location") ?? ""));
    expect(authorize.status).toBe(302);
    const callback = authorize.headers.get("location") ?? "";
    const page = await route(
      new Request(callback, cookieJar ? { headers: { Cookie: cookie } } : {}),
    );
    return { page, text: await page.text(), callback, cookie, started };
  };
  const results = async () =>
    (await harness!.commit((tx) => tx.scanEntries({ conversationId: root.id }, 200), context)).items
      .slice()
      .reverse()
      .flatMap((entry) => {
        const message = entry.model?.[0];
        return message?.role === "toolResult"
          ? [
              {
                text: message.content
                  .flatMap((part) => (part.type === "text" ? [part.text] : []))
                  .join(""),
                isError: message.isError === true,
              },
            ]
          : [];
      });
  return {
    network,
    host,
    harness,
    root,
    faux,
    box,
    route,
    browse,
    results,
    tokens,
    later: (ms: number) => {
      clock += ms;
    },
    refreshes: () =>
      network.seen.tokens.filter((form) => form.get("grant_type") === "refresh_token").length,
  };
}

export type World = Awaited<ReturnType<typeof workspace>>;

/** Adds Docs from the catalog and starts its sign-in: the start link. */
export async function startDocs(world: World, extra: { label?: string; account?: string } = {}) {
  let app = (await readApps(world.harness, context)).find((each) => each.catalog === "docs");
  if (app === undefined) {
    const installed = await appsOperation(world.host, {
      op: "install",
      catalog: "docs",
      by: "ada",
    });
    if (!installed.ok) throw new Error(installed.error);
    app = (await readApps(world.harness, context)).find((each) => each.catalog === "docs")!;
  }
  const started = await appsOperation(world.host, {
    op: "sign-in",
    app: app.id,
    by: "ada",
    ...extra,
  });
  if (!started.ok) throw new Error(started.error);
  return { app: app.id, signIn: started.signIn!, view: started.view };
}
