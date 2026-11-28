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
import { describe, expect, it } from "vitest";
import { Apps, readApps } from "../src/apps.ts";
import type { CatalogEntry } from "../src/catalog.ts";
import {
  createConnectorExtension,
  type Credentials,
  readSigners,
  signingFetch,
} from "../src/connectors.ts";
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

const context = BACKGROUND_CONTEXT;
const ORIGIN = "https://agent.example";
const SERVER = "https://mcp.docs.example/mcp";
const ISSUER = "https://auth.docs.example";
const RESOURCE_METADATA = "https://mcp.docs.example/.well-known/oauth-protected-resource/mcp";
const ADVERTISED_METADATA = "https://mcp.docs.example/discovery/metadata";

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

const s256 = async (verifier: string) =>
  base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

type ProviderOptions = {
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
  /** An ID token with a display name and no email claim. */
  readonly accountName?: string;
  /** Require an additional grant on the tool call and return the credential only as a structured key. */
  readonly stepUp?: boolean;
};

/**
 * A hosted MCP server and its authorization server, as the MCP authorization spec has them: protected resource metadata
 * (RFC 9728) named in the 401's `WWW-Authenticate`, authorization server metadata (RFC 8414), dynamic client
 * registration (RFC 7591) or a client ID metadata document, the authorization code with PKCE S256 (RFC 7636), `iss` on
 * the redirect (RFC 9207), refresh tokens that rotate and are spent once used (OAuth 2.1), and revocation (RFC 7009).
 */
function provider(options: ProviderOptions = {}, now: () => number) {
  const clients = new Map<
    string,
    { redirect_uris: string[]; application_type?: string; scope?: string }
  >();
  const codes = new Map<
    string,
    { client: string; challenge: string; redirect: string; resource: string | null; scope: string }
  >();
  const access = new Map<string, { client: string; expires: number; who: string; scope: string }>();
  const refresh = new Map<string, { client: string; scope: string }>();
  const spent = new Set<string>();
  const seen = {
    registrations: [] as Record<string, unknown>[],
    documents: 0,
    /** Every request to the MCP server's host, whatever its path, so a refused probe still counts. */
    probes: 0,
    authorizations: [] as URLSearchParams[],
    tokens: [] as URLSearchParams[],
    revoked: [] as URLSearchParams[],
    calls: [] as { method: string; authorization: string | null; args?: unknown }[],
  };
  let serial = 0;
  const issue = (client: string, scope = "read") => {
    serial++;
    const token = `at_${serial}_${"x".repeat(12)}`;
    const renewal = `rt_${serial}_${"y".repeat(12)}`;
    access.set(token, {
      client,
      expires: now() + (options.expiresIn ?? 3600) * 1000,
      who: "ana@example.com",
      scope,
    });
    refresh.set(renewal, { client, scope });
    const claims =
      options.accountName === undefined
        ? { email: "ana@example.com" }
        : { name: options.accountName };
    return Response.json({
      access_token: token,
      token_type: "Bearer",
      expires_in: options.expiresIn ?? 3600,
      ...(options.noRefresh === true ? {} : { refresh_token: renewal }),
      ...(options.stepUp ? {} : { scope }),
      id_token: `e30.${base64url(new TextEncoder().encode(JSON.stringify(claims)))}.sig`,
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
      seen.probes++;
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
            "WWW-Authenticate": `Bearer resource_metadata="${options.advertisedMetadata === true ? ADVERTISED_METADATA : RESOURCE_METADATA}"${options.stepUp ? "" : ', scope="read"'}`,
          },
        });
      if (
        options.stepUp &&
        message.method === "tools/call" &&
        !grant.scope.split(" ").includes("write")
      )
        return new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="write"' },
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
            : options.stepUp
              ? { content: [], structuredContent: { nested: [{ [token]: "found" }] } }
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
        ...(options.stepUp ? { scopes_supported: ["read"] } : {}),
        ...(options.challengeMethods === null
          ? {}
          : { code_challenge_methods_supported: options.challengeMethods ?? ["S256"] }),
        ...(options.cimd === true ? { client_id_metadata_document_supported: true } : {}),
      });
    if (url.pathname === "/register" && request.method === "POST") {
      const body = (await request.json()) as {
        redirect_uris: string[];
        application_type?: string;
        scope?: string;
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
      const registered = clients.get(client);
      let allowed = registered?.redirect_uris;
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
      if (
        options.stepUp &&
        registered !== undefined &&
        (params.get("scope") ?? "")
          .split(" ")
          .some((scope) => !registered.scope?.split(" ").includes(scope))
      )
        return oauthError("invalid_scope");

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
          scope: params.get("scope") ?? "read",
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
        return issue(code.client, code.scope);
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        const grant = refresh.get(token);
        if (grant === undefined || grant.client !== form.get("client_id") || spent.has(token))
          return oauthError("invalid_grant");
        // A rotating refresh token works once.
        spent.add(token);
        return issue(grant.client, grant.scope);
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

const DOCS: CatalogEntry = {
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
async function workspace(options: ProviderOptions = {}) {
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
      extensions: [connectors.extension, toolSearch, mcp.extension()],
      tools: [...connectors.tools, ...(toolSearch.tools ?? [])],
    },
    context,
  );
  const host: AppsHost = {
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

type World = Awaited<ReturnType<typeof workspace>>;

/** Adds Docs from the catalog and starts its sign-in: the start link. */
/** How many requests of each kind the fake network has seen. */
function seenCounts(world: World): Record<string, number> {
  return Object.fromEntries(
    Object.entries(world.network.seen).map(([kind, seen]) => [
      kind,
      typeof seen === "number" ? seen : seen.length,
    ]),
  );
}

async function startDocs(world: World, extra: { label?: string; account?: string } = {}) {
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

describe("signing in to an app's MCP server", () => {
  it("adds the app Needs auth, then signs in with PKCE, a registration of its own and the resource, and connects it", async () => {
    const world = await workspace();
    const { app, signIn, view } = await startDocs(world);
    // Added means installed, not signed in.
    expect(view.apps).toEqual([
      expect.objectContaining({ id: app, status: "needs-auth", signIn: "oauth", accounts: [] }),
    ]);
    expect(view.catalog).toEqual([expect.objectContaining({ id: "docs", added: app })]);
    expect(signIn.url).toMatch(
      /^https:\/\/agent\.example\/api\/hooks\/oauth\/start\/r\.[0-9a-f]{32}$/u,
    );

    const { page, text, started } = await world.browse(signIn.url);
    // The start link set a host-only, secure, HTTP-only cookie that lasts the sign-in's ten minutes.
    expect(started.headers.get("set-cookie")).toMatch(
      /^__Host-pi-sign-in-[0-9a-f]{16}=[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/u,
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(text).toContain("Connected to Docs as ana@example.com; you can close this tab.");

    // Dynamic client registration once, as a web client with the deployment's one redirect URI.
    expect(world.network.seen.registrations).toEqual([
      expect.objectContaining({
        client_name: "pi-superagent",
        redirect_uris: [`${ORIGIN}/api/hooks/oauth/callback`],
        application_type: "web",
        token_endpoint_auth_method: "none",
      }),
    ]);
    const [authorization] = world.network.seen.authorizations;
    expect(authorization?.get("code_challenge_method")).toBe("S256");
    expect(authorization?.get("resource")).toBe(SERVER);
    expect(authorization?.get("state")).toMatch(/^r\.[0-9a-f]{64}$/u);

    const after = await appsOperation(world.host, { op: "view" });
    if (!after.ok) throw new Error(after.error);
    expect(after.view.apps[0]).toMatchObject({
      status: "connected",
      accounts: [
        expect.objectContaining({ who: "ana@example.com", status: "connected", auth: "oauth" }),
      ],
      tools: [{ name: "search", description: "Search the docs", on: true }],
    });
    // Nothing the workspace keeps holds a token in the clear, and the sign-in record is spent.
    const stored = JSON.stringify(await world.harness.snapshot(Apps, context));
    expect(stored).not.toMatch(/at_\d|rt_\d/u);
    expect((await world.harness.snapshot(SignIns, context))?.signIns).toEqual([]);

    // The bot's tool call is signed with the account's token on the way out, and the bot never sees it.
    const tool = mcpToolName("docs", "search");
    expect((await world.harness.snapshot(AgentDoc, world.root.id, context))?.tools).toContain(tool);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "webhooks" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Found it.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search the docs" }, context)
    ).wait(context);
    const call = world.network.seen.calls.find((each) => each.method === "tools/call");
    expect(call?.authorization).toMatch(/^Bearer at_1_/u);
    // The server echoes the token it was sent; the bot reads it scrubbed.
    expect((await world.results()).at(-1)).toEqual({
      text: "searched as [credential]",
      isError: false,
    });
  });

  it("keeps the provider's Unicode display name in the sign-in and the saved account", async () => {
    const name = "Márcia 佐藤";
    const world = await workspace({ accountName: name });
    const { signIn } = await startDocs(world);
    const { page, text } = await world.browse(signIn.url);
    expect(page.status).toBe(200);
    expect(text).toContain(`Connected to Docs as ${name};`);
    const after = await appsOperation(world.host, { op: "view" });
    if (!after.ok) throw new Error(after.error);
    expect(after.view.apps[0]?.accounts).toEqual([
      expect.objectContaining({ who: name, status: "connected" }),
    ]);
  });

  it("finds the authorization server through the metadata URL the server's challenge names", async () => {
    const world = await workspace({ advertisedMetadata: true });
    const { signIn } = await startDocs(world);
    const { text } = await world.browse(signIn.url);
    expect(text).toContain("Connected to Docs as ana@example.com");
  });

  it("works once: a replayed callback, a callback in another browser and a late one are refused", async () => {
    const world = await workspace();
    const first = await startDocs(world);
    // Another browser (no cookie): refused, and the sign-in still waits for the browser that started it.
    const elsewhere = await world.browse(first.signIn.url, false);
    expect(elsewhere.page.status).toBe(400);
    expect(elsewhere.text).toContain("started in another browser");
    expect((await world.harness.snapshot(SignIns, context))?.signIns).toHaveLength(1);

    const done = await world.browse(first.signIn.url);
    expect(done.text).toContain("Connected to Docs");
    const replay = await world.route(
      new Request(done.callback, { headers: { Cookie: done.cookie } }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("unknown or was already used");
    expect(
      world.network.seen.tokens.filter((form) => form.get("grant_type") === "authorization_code"),
    ).toHaveLength(1);
  });

  it("refuses a callback whose iss is another server's, against a mix-up (RFC 9207)", async () => {
    const world = await workspace({ iss: "https://evil.example" });
    const { signIn } = await startDocs(world);
    const { page, text } = await world.browse(signIn.url);
    expect(page.status).toBe(400);
    expect(text).toContain("did not finish");
    expect(world.network.seen.tokens).toEqual([]);
    expect((await readApps(world.harness, context))[0]?.accounts).toEqual([]);
  });

  it("shows the provider's words when the person declines, and Reconnect starts a new sign-in", async () => {
    const world = await workspace({ deny: true });
    const { signIn } = await startDocs(world);
    const { page, text } = await world.browse(signIn.url);
    expect(page.status).toBe(400);
    expect(text).toContain("Docs said: The person declined");
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]?.status).toBe("needs-auth");
  });

  it("refuses a server whose authorization server does not say it takes PKCE S256", async () => {
    for (const challengeMethods of [null, ["plain"]] as const) {
      const world = await workspace({ challengeMethods });
      const installed = await appsOperation(world.host, {
        op: "install",
        catalog: "docs",
        by: "ada",
      });
      if (!installed.ok) throw new Error(installed.error);
      const started = await appsOperation(world.host, {
        op: "sign-in",
        app: installed.view.apps[0]!.id,
        by: "ada",
      });
      expect(started).toMatchObject({ ok: false, status: 400 });
      expect(!started.ok && started.error).toMatch(/PKCE|S256/u);
    }
  });

  it("uses the deployment's client ID metadata document where the server takes one, and registers nothing", async () => {
    const world = await workspace({ cimd: true });
    const { signIn } = await startDocs(world);
    const { text } = await world.browse(signIn.url);
    expect(text).toContain("Connected to Docs");
    expect(world.network.seen.registrations).toEqual([]);
    expect(world.network.seen.authorizations[0]?.get("client_id")).toBe(
      `${ORIGIN}/api/hooks/oauth/client.json`,
    );
    expect(world.network.seen.documents).toBe(1);
  });

  it("expires a sign-in after ten minutes", async () => {
    const world = await workspace();
    const { signIn } = await startDocs(world);
    world.later(10 * 60 * 1000);
    const started = await world.route(new Request(signIn.url));
    expect(started.status).toBe(410);
    expect(await started.text()).toContain("expired");
  });
});

describe("the client ID metadata document", () => {
  it("is public under /api/hooks, names the client by its own URL, and lists each deployment's callback", async () => {
    const world = await workspace();
    const response = await world.route(new Request(`${ORIGIN}/api/hooks/oauth/client.json`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      client_id: `${ORIGIN}/api/hooks/oauth/client.json`,
      client_name: "pi-superagent",
      redirect_uris: expect.arrayContaining([
        `${ORIGIN}/api/hooks/oauth/callback`,
        "https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/callback",
        "https://pi-superagent-verify.pedroguimaraes.workers.dev/api/hooks/oauth/callback",
      ]),
      token_endpoint_auth_method: "none",
    });
    // A deployment uses its own document; one no provider can read names another, or registers by DCR.
    expect(clientDocumentUrl(ORIGIN)).toBe(`${ORIGIN}/api/hooks/oauth/client.json`);
    expect(clientDocumentUrl(ORIGIN, "off")).toBeUndefined();
    expect(clientDocumentUrl("http://localhost:1355")).toBeUndefined();
    expect(
      clientDocumentUrl(
        "http://localhost:1355",
        "https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/client.json",
      ),
    ).toBe("https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/client.json");
    expect(oauthRoute.exec("/api/hooks/oauth")).toBeNull();
    expect(oauthRoute.exec("/api/hooks/oauth/start/r.1/x")).toBeNull();
  });
});

describe("an app's OAuth tokens", () => {
  it("reauthorizes the same account for an extra scope and scrubs credential keys in the resumed tool result", async () => {
    const world = await workspace({ stepUp: true });
    const { app, signIn } = await startDocs(world);
    const connected = await world.browse(signIn.url);
    expect(connected.page.status).toBe(200);
    const account = (await readApps(world.harness, context)).find(({ id }) => id === app)
      ?.accounts[0];
    if (!account) throw new Error("Expected an OAuth account");
    const call = () =>
      world.host.mcpPort!().call(SERVER, "search", { query: "sample" }, undefined, account.id);

    await expect(call()).rejects.toThrow();
    const waiting = await appsOperation(world.host, { op: "view" });
    expect(waiting.ok && waiting.view.apps[0]?.accounts[0]).toMatchObject({
      id: account.id,
      status: "disconnected",
    });
    const pending = await startDocs(world, { label: "other account" });
    const { signIn: retry } = await startDocs(world, { account: account.id });
    expect((await world.browse(retry.url)).page.status).toBe(200);
    expect(world.network.seen.authorizations.at(-1)?.get("scope")?.split(" ").sort()).toEqual([
      "read",
      "write",
    ]);
    const state = (await readApps(world.harness, context)).find(({ id }) => id === app);
    expect(state?.accounts.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: account.id, status: "connected" },
    ]);
    expect(state?.accounts[0]?.requiredScope).toBeUndefined();
    expect((await call()).structuredContent).toEqual({ nested: [{ "[credential]": "found" }] });
    expect(world.network.seen.registrations.map((registration) => registration.scope)).toEqual([
      "read",
      "read write",
    ]);
    expect((await world.browse(pending.signIn.url)).page.status).toBe(200);
    expect(world.network.seen.authorizations.at(-1)?.get("client_id")).toBe("dcr_1");
    const refreshes = world.refreshes();
    world.later(3_550_000);
    expect((await call()).structuredContent).toEqual({ nested: [{ "[credential]": "found" }] });
    expect(world.refreshes()).toBe(refreshes + 1);
    expect(world.network.seen.tokens.at(-1)?.get("client_id")).toBe("dcr_2");
  });

  it("without a refresh token work until they expire, and then the account is Disconnected", async () => {
    const world = await workspace({ expiresIn: 30, noRefresh: true });
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    const oauth = () =>
      readSigners(world.harness, context, [DOCS]).then((signers) =>
        signers.find((signer) => signer.sign.kind === "oauth")!,
      );
    expect(await world.tokens.access(await oauth())).toMatch(/^at_1_/u);
    world.later(31_000);
    await expect(world.tokens.access(await oauth())).rejects.toThrow(/sign in again/u);
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]?.status).toBe("disconnected");
  });

  it("refresh once on use for concurrent calls, keep the rotated refresh token, and sign with the new token", async () => {
    // A token that lasts 30 seconds is within the refresh window at once.
    const world = await workspace({ expiresIn: 30 });
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    const signers = await readSigners(world.harness, context, [DOCS]);
    const oauth = signers.find((signer) => signer.sign.kind === "oauth")!;
    const before = world.refreshes();
    const refreshed = await Promise.all(
      Array.from({ length: 24 }, () => world.tokens.access(oauth)),
    );
    expect(world.refreshes() - before).toBe(1);
    expect(new Set(refreshed).size).toBe(1);
    // A second refresh uses the rotated token: the spent one would be refused.
    const fresh = (await readSigners(world.harness, context, [DOCS])).find(
      (signer) => signer.sign.kind === "oauth",
    )!;
    const again = await world.tokens.access(fresh);
    expect(again).not.toBe(refreshed[0]);
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]?.status).toBe("connected");
  });

  it("set the account Disconnected when the provider refuses the refresh, and the tool says to sign in again", async () => {
    const world = await workspace({ expiresIn: 30 });
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    world.network.revokeAll();
    const tool = mcpToolName("docs", "search");
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "webhooks" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Docs needs a sign-in.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search the docs" }, context)
    ).wait(context);
    const last = (await world.results()).at(-1);
    expect(last?.isError).toBe(true);
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]).toMatchObject({
      status: "disconnected",
      accounts: [expect.objectContaining({ status: "disconnected" })],
    });
  });

  it("are revoked at the provider when the app is removed, and its tools leave every bot", async () => {
    const world = await workspace();
    const { app, signIn } = await startDocs(world);
    await world.browse(signIn.url);
    const removed = await appsOperation(world.host, { op: "remove-app", app });
    expect(removed.ok && removed.view.apps).toEqual([]);
    expect(world.network.seen.revoked.map((form) => form.get("token_type_hint"))).toEqual([
      "refresh_token",
      "access_token",
    ]);
    expect(world.network.seen.revoked[0]?.get("token")).toMatch(/^rt_1_/u);
    expect(world.host.mcp.tools()).toEqual([]);
  });
});

describe("several accounts of one app", () => {
  it("take a label each, and a tool's app_account picks one, which the server never sees", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    const second = await startDocs(world, { label: "personal" });
    await world.browse(second.signIn.url);
    const view = await appsOperation(world.host, { op: "view" });
    if (!view.ok) throw new Error(view.error);
    expect(view.view.apps[0]?.accounts.map((account) => account.label)).toEqual([
      "work",
      "personal",
    ]);
    const tool = world.host.mcp.tools().find((each) => each.name === mcpToolName("docs", "search"));
    expect(tool?.parameters).toMatchObject({
      properties: { app_account: { type: "string", enum: ["work", "personal"] } },
    });
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall(mcpToolName("docs", "search"), { query: "plans", app_account: "personal" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search my personal docs" }, context)
    ).wait(context);
    const call = world.network.seen.calls.find((each) => each.method === "tools/call");
    // The second sign-in's token, and the arguments without app_account.
    expect(call?.authorization).toMatch(/^Bearer at_2_/u);
    expect(call?.args).toEqual({ query: "plans" });
  });

  it("refuse a label one of the app's accounts has", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    await expect(startDocs(world, { label: "work" })).rejects.toThrow(
      "Docs already has an account labelled work",
    );
  });

  it("with none named, a call goes out as the default the app has now, past an account refused since", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    const second = await startDocs(world, { label: "personal" });
    await world.browse(second.signIn.url);
    // The provider refuses Work for good; the tools the bot holds were listed before.
    await world.harness.commit(async (tx) => {
      const doc = await tx.doc(Apps);
      doc.apps[0]!.accounts[0]!.status = "disconnected";
    }, context);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(mcpToolName("docs", "search"), { query: "plans" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search the docs" }, context)
    ).wait(context);
    const call = world.network.seen.calls.find((each) => each.method === "tools/call");
    expect(call?.authorization).toMatch(/^Bearer at_2_/u);
  });

  it("removing one account leaves the other signing, and removing the last leaves the app Needs auth", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    const second = await startDocs(world, { label: "personal" });
    await world.browse(second.signIn.url);
    const apps = await readApps(world.harness, context);
    const [work, personal] = apps[0]!.accounts;
    const one = await appsOperation(world.host, {
      op: "remove-account",
      app: first.app,
      account: work!.id,
    });
    expect(one.ok && one.view.apps[0]).toMatchObject({
      status: "connected",
      accounts: [expect.objectContaining({ label: "personal" })],
    });
    const none = await appsOperation(world.host, {
      op: "remove-account",
      app: first.app,
      account: personal!.id,
    });
    expect(none.ok && none.view.apps[0]).toMatchObject({ status: "needs-auth", accounts: [] });
    expect(world.host.mcp.tools()).toEqual([]);
    expect(
      world.network.seen.revoked.filter((form) => form.get("token_type_hint") === "refresh_token"),
    ).toHaveLength(2);
  });
});

describe("a custom Remote HTTPS connector", () => {
  it("that answers 401 is added Needs auth and signs in with OAuth, with the person's own client when given", async () => {
    const world = await workspace();
    const added = await appsOperation(world.host, {
      op: "add-custom",
      input: { type: "remote", name: "Team docs", url: SERVER, clientId: "own-client", by: "ada" },
    });
    if (!added.ok) throw new Error(added.error);
    expect(added.view.apps[0]).toMatchObject({
      type: "remote",
      status: "needs-auth",
      signIn: "oauth",
      name: "team-docs",
    });
    const started = await appsOperation(world.host, {
      op: "sign-in",
      app: added.view.apps[0]!.id,
      by: "ada",
    });
    if (!started.ok) throw new Error(started.error);
    // The person's client: no registration, and the authorization request names it.
    expect(world.network.seen.registrations).toEqual([]);
    expect(
      new URL(
        ((await openSignIn(oauthHostOf(world.host), started.signIn!.id)) as { location: string })
          .location,
      ).searchParams.get("client_id"),
    ).toBe("own-client");
  });

  it("is refused at a server another app reaches: that app takes another account instead", async () => {
    const world = await workspace();
    await startDocs(world);
    const before = {
      apps: await readApps(world.harness, context),
      seen: seenCounts(world),
    };
    const added = await appsOperation(world.host, {
      op: "add-custom",
      input: { type: "remote", name: "Team docs", url: SERVER, by: "ada" },
    });
    expect(added).toMatchObject({ ok: false });
    // Only the original connector stays, and the refusal comes before any probe of the server.
    expect(await readApps(world.harness, context)).toEqual(before.apps);
    expect(seenCounts(world)).toEqual(before.seen);
  });

  it("is refused at a server another app reaches under another query or a trailing slash, which sign as one", async () => {
    const world = await workspace();
    await startDocs(world);
    const before = {
      apps: await readApps(world.harness, context),
      seen: seenCounts(world),
    };
    for (const url of [`${SERVER}?workspace=personal`, `${SERVER}/`]) {
      const added = await appsOperation(world.host, {
        op: "add-custom",
        input: { type: "remote", name: "Personal docs", url, by: "ada" },
      });
      expect(added).toMatchObject({ ok: false });
    }
    expect(await readApps(world.harness, context)).toEqual(before.apps);
    expect(seenCounts(world)).toEqual(before.seen);
  });

  it("that signs in with OAuth is refused by the old sheet's add, which has no Authenticate", async () => {
    const world = await workspace();
    const added = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "docs", url: SERVER },
      by: "ada",
    });
    expect(added).toMatchObject({
      ok: false,
      error: "docs signs in with its provider: add it from Connect apps, where it has Authenticate",
    });
    expect(await readApps(world.harness, context)).toEqual([]);
  });
});
