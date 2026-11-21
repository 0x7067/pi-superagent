import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import {
  auth,
  type AuthorizationServerMetadata,
  extractWWWAuthenticateParams,
  OAuthError,
  OAuthErrorCode,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  refreshAuthorization,
} from "@modelcontextprotocol/client";
import {
  type AppAccount,
  Apps,
  accountAad,
  type InstalledApp,
  MAX_ACCOUNTS_PER_APP,
  plain,
  serverUrl,
  signInOf,
} from "./apps.ts";
import type { CatalogEntry } from "./catalog.ts";
import type { FetchLike, Signer, TokenSource } from "./connectors.ts";
import { recordId, type SecretBox } from "./secrets.ts";

/**
 * OAuth for the apps' MCP servers (docs/adr/0002-connectors.md, "The sign-in, end to end"). The Session holds every
 * step; nothing passes through the computer or a model.
 *
 * 1. **Start.** {@link startSignIn} discovers the server's authorization server, registers this deployment as its
 *    client when it is not yet (a client ID metadata document where the server takes one, else dynamic client
 *    registration, else the person's own **Client ID**), and keeps a sign-in record: the PKCE verifier sealed, a hash
 *    of the 256-bit `state`, and an expiry ten minutes out. The person's browser opens the start link,
 *    `/api/hooks/oauth/start/<sign-in>`, which binds the browser with a `__Host-` cookie ({@link openSignIn}) and
 *    sends it to the provider.
 * 2. **Callback.** The provider sends the browser to `/api/hooks/oauth/callback`. {@link finishSignIn} checks the
 *    state's hash, the expiry and the cookie, spends the record so it works once, has the SDK check `iss` (RFC 9207)
 *    and exchange the code with the verifier, and seals the token set into the account.
 * 3. **Use.** An access token is refreshed before it is used when it is within a minute of its expiry, one refresh per
 *    account at a time ({@link oauthTokens}), and a refused refresh sets the account **Disconnected**.
 * 4. **Remove.** {@link revokeAccount} revokes the token at the provider (RFC 7009) when it has an endpoint for it.
 *
 * The client is the MCP TypeScript SDK's: `auth()` runs discovery, registration, PKCE S256, `resource` (RFC 8707) and
 * the `iss` check; the provider below keeps what it saves in the Session's documents, sealed.
 */

/** How long a sign-in waits for the person, as Grok Bot's ("Finish the sign-in within about 10 minutes"). */
export const SIGN_IN_MS = 10 * 60 * 1000;
/** How close to its expiry an access token is refreshed before it is used. */
export const REFRESH_AHEAD_MS = 60 * 1000;
/** How many sign-ins may wait at once in a workspace. */
export const MAX_OPEN_SIGN_INS = 20;
/** How long a revocation may take: an app is removed whether or not the provider answers. */
const REVOKE_MS = 5_000;

export const CALLBACK_PATH = "/api/hooks/oauth/callback";
export const CLIENT_DOCUMENT_PATH = "/api/hooks/oauth/client.json";
export const START_PATH = "/api/hooks/oauth/start/";
export const CLIENT_NAME = "pi-superagent";

/**
 * The deployments whose callbacks the client ID metadata document lists (the owner's decision of 2026-11-21): production,
 * the verify deployment, and local development. A deployment signs in with its own document by default; one whose
 * document no provider can read (a local Worker, or a deployment whose `/api/hooks` is behind Access) names another
 * in `OAUTH_CLIENT_DOCUMENT`, whose list has its callback, or `off` to register by DCR instead.
 */
export const KNOWN_ORIGINS = [
  "https://pi-superagent.pedroguimaraes.workers.dev",
  "https://pi-superagent-verify.pedroguimaraes.workers.dev",
  "http://localhost:1355",
  "http://pi-superagent.localhost:1355",
] as const;

/** The client ID metadata document a deployment serves at {@link CLIENT_DOCUMENT_PATH}. */
export function clientDocument(origin: string): OAuthClientMetadata & { client_id: string } {
  return {
    client_id: `${origin}${CLIENT_DOCUMENT_PATH}`,
    client_name: CLIENT_NAME,
    redirect_uris: [
      ...new Set([
        `${origin}${CALLBACK_PATH}`,
        ...KNOWN_ORIGINS.map((each) => `${each}${CALLBACK_PATH}`),
      ]),
    ],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
  } as OAuthClientMetadata & { client_id: string };
}

/**
 * The client id a deployment at `origin` signs in with by metadata document, or undefined when it registers by DCR.
 * `setting` is the Worker's `OAUTH_CLIENT_DOCUMENT`: empty for its own document (https only), `off` for none, or the
 * URL of another deployment's document.
 */
export function clientDocumentUrl(origin: string, setting = ""): string | undefined {
  const chosen = setting.trim();
  if (chosen === "off") return undefined;
  if (chosen !== "") return chosen.startsWith("https://") ? chosen : undefined;
  return origin.startsWith("https://") ? `${origin}${CLIENT_DOCUMENT_PATH}` : undefined;
}

/** A sign-in waiting for the person's browser. */
export type SignInRecord = {
  /** `<workspace>.<random>`: the start link's last segment. */
  readonly id: string;
  /** SHA-256 of the `state`, hex. */
  readonly state: string;
  readonly app: string;
  /** The account a **Reconnect** signs in again; absent for a new one. */
  readonly account?: string;
  /** The label the person gave a new account. */
  readonly label: string;
  readonly by: string;
  readonly redirectUri: string;
  /** Where the start link sends the browser: the provider's authorization endpoint, with every parameter. */
  readonly authorizeUrl: string;
  /** The PKCE verifier, sealed for `sign-in:<id>`. */
  readonly verifier: string;
  /** The exact OAuth client used to create this authorization URL, sealed for the sign-in. */
  readonly client?: string;
  /** What discovery found (RFC 9728, RFC 8414), so the callback checks the same authorization server. */
  readonly discovery: JsonObject;
  /** SHA-256 of the browser's binding cookie, once the start link opened. */
  readonly cookie?: string;
  /** The Connect card (src/connect.ts) this sign-in answers, when a bot asked for it. */
  readonly card?: string;
  readonly expiresAt: number;
  readonly at: number;
};

export const SignIns = defineDoc<{ signIns: SignInRecord[] }>({
  kind: "app.sign-ins",
  version: 1,
  scope: "session",
  initial: () => ({ signIns: [] }),
  checkpointWhen: () => false,
});

/** A client registration of this workspace with one authorization server, for one redirect URI. */
type ClientRecord = {
  readonly issuer: string;
  readonly redirectUri: string;
  /** The client information, as JSON, sealed for `oauth-client:<issuer> <redirect URI>`. */
  readonly info: string;
  readonly scope?: string;
  readonly at: number;
};

/** The workspace's registrations: one per authorization server, never shared with another workspace. */
export const OAuthClients = defineDoc<{ clients: ClientRecord[] }>({
  kind: "app.oauth-clients",
  version: 1,
  scope: "session",
  initial: () => ({ clients: [] }),
  checkpointWhen: () => false,
});

const clientAad = (issuer: string, redirectUri: string) => `oauth-client:${issuer} ${redirectUri}`;

/** What an OAuth account's credential holds, sealed: everything a refresh and a revocation need. */
export type TokenSet = {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly token_type?: string;
  readonly scope?: string;
  /** Unix milliseconds. */
  readonly expires_at?: number;
  readonly issuer: string;
  readonly authorization_server: string;
  readonly resource?: string;
  readonly client: { readonly client_id: string; readonly client_secret?: string };
  readonly metadata: {
    readonly issuer: string;
    readonly token_endpoint: string;
    readonly revocation_endpoint?: string;
    readonly token_endpoint_auth_methods_supported?: readonly string[];
    readonly revocation_endpoint_auth_methods_supported?: readonly string[];
  };
};

/** Why a sign-in could not start or finish, in words a person reads. */
export class SignInRefusal extends Error {}

const encoder = new TextEncoder();

export async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * Which workspace a sign-in belongs to, in its id and its `state`, so the public routes find its Session without a
 * sign-in of their own: `r` the served repository's, `w<uuid>` a workspace a person created.
 */
export type WorkspaceSelector =
  | { readonly kind: "repo" }
  | { readonly kind: "workspace"; readonly id: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export const selectorTag = (selector: WorkspaceSelector): string =>
  selector.kind === "repo" ? "r" : `w${selector.id}`;

/** The workspace a sign-in id or a state names, or undefined when it names none. */
export function selectorOf(value: string): WorkspaceSelector | undefined {
  const tag = value.split(".")[0] ?? "";
  if (tag === "r") return { kind: "repo" };
  const id = tag.slice(1);
  if (!UUID.test(id)) return undefined;
  if (tag.startsWith("w")) return { kind: "workspace", id };
  return undefined;
}

/** The prefix of the cookies that bind a browser to a sign-in. */
export const COOKIE_PREFIX = "__Host-pi-sign-in-";

/** The name of the cookie that binds a browser to one sign-in, after its state's hash: the callback knows only the state. */
export const cookieName = (stateHash: string): string =>
  `${COOKIE_PREFIX}${stateHash.slice(0, 16)}`;

const discoveryOf = (record: SignInRecord): OAuthDiscoveryState =>
  record.discovery as unknown as OAuthDiscoveryState;

/** What the sign-in needs from the Session. */
export type OAuthHost = {
  readonly harness: Pick<Harness, "commit" | "snapshot">;
  readonly box: SecretBox;
  readonly catalog: readonly CatalogEntry[];
  /** The Worker's network to the providers; tests pass mock authorization servers. */
  readonly fetch: FetchLike;
  readonly now?: () => number;
  /** The Worker's `OAUTH_CLIENT_DOCUMENT` ({@link clientDocumentUrl}); its own document when absent. */
  readonly clientDocument?: string;
  readonly context: Context;
};

/** The Worker's fetch in the shape the SDK calls it. */
const sdkFetch =
  (fetcher: FetchLike) =>
  (input: string | URL, init?: RequestInit): Promise<Response> =>
    fetcher(new Request(input, init));

/** The person's own client of a custom connector, when they gave one. */
async function customClient(
  host: OAuthHost,
  app: InstalledApp,
): Promise<OAuthClientInformationMixed | undefined> {
  const custom = app.custom;
  if (custom?.type !== "remote" || custom.clientId === undefined) return undefined;
  return {
    client_id: custom.clientId,
    ...(custom.clientSecret === undefined
      ? {}
      : { client_secret: await host.box.open(`app:${app.id}:client`, custom.clientSecret) }),
  };
}

/**
 * The SDK's provider over what one sign-in has kept and what it is about to keep. Nothing is written while the SDK
 * runs: what it saves is gathered here, and the caller commits it once `auth()` returned.
 */
class SignInProvider implements OAuthClientProvider {
  staged: {
    client?: { issuer: string; info: OAuthClientInformationMixed; cached?: true };
    verifier?: string;
    authorizeUrl?: URL;
    discovery?: OAuthDiscoveryState;
    tokens?: OAuthTokens & { issuer?: string };
  } = {};

  private readonly host: OAuthHost;
  private readonly redirectUri: string;
  private readonly own: OAuthClientInformationMixed | undefined;
  private readonly stateValue: string | undefined;
  private readonly kept: { verifier?: string; discovery?: OAuthDiscoveryState; scope?: string };

  constructor(
    host: OAuthHost,
    redirectUri: string,
    own: OAuthClientInformationMixed | undefined,
    stateValue: string | undefined,
    kept: { verifier?: string; discovery?: OAuthDiscoveryState; scope?: string } = {},
  ) {
    this.host = host;
    this.redirectUri = redirectUri;
    this.own = own;
    this.stateValue = stateValue;
    this.kept = kept;
  }

  get redirectUrl(): string {
    return this.redirectUri;
  }

  get clientMetadataUrl(): string | undefined {
    // The person's own client is the client; otherwise this deployment's document, where it has one.
    return this.own === undefined
      ? clientDocumentUrl(new URL(this.redirectUri).origin, this.host.clientDocument)
      : undefined;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: [this.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "web",
    } as OAuthClientMetadata;
  }

  state(): string {
    if (this.stateValue === undefined) throw new Error("A callback starts no new sign-in");
    return this.stateValue;
  }

  async clientInformation(ctx?: {
    issuer: string;
  }): Promise<OAuthClientInformationMixed | undefined> {
    if (this.own !== undefined)
      return ctx === undefined ? this.own : { ...this.own, issuer: ctx.issuer };
    if (this.staged.client !== undefined) return this.staged.client.info;
    if (ctx === undefined) return undefined;
    const record = (
      await this.host.harness.snapshot(OAuthClients, this.host.context)
    )?.clients.find((each) => each.issuer === ctx.issuer && each.redirectUri === this.redirectUri);
    if (record === undefined) return undefined;
    const info = JSON.parse(
      await this.host.box.open(clientAad(record.issuer, record.redirectUri), record.info),
    ) as OAuthClientInformationMixed;
    if (
      this.kept.scope !== undefined &&
      info.client_id !== this.clientMetadataUrl &&
      this.kept.scope.split(" ").some((scope) => !record.scope?.split(" ").includes(scope))
    )
      return undefined;
    this.staged.client = { issuer: record.issuer, info, cached: true };
    return info;
  }

  saveClientInformation(info: OAuthClientInformationMixed, ctx?: { issuer: string }): void {
    if (this.own !== undefined) return;
    this.staged.client = { issuer: ctx?.issuer ?? "", info };
  }

  tokens(): undefined {
    // A sign-in always asks the person: a refresh is the Session's own (`oauthTokens`), never the SDK's.
    return undefined;
  }

  saveTokens(tokens: OAuthTokens & { issuer?: string }): void {
    this.staged.tokens = tokens;
  }

  redirectToAuthorization(url: URL): void {
    this.staged.authorizeUrl = url;
  }

  saveCodeVerifier(verifier: string): void {
    this.staged.verifier = verifier;
  }

  codeVerifier(): string {
    if (this.kept.verifier === undefined) throw new Error("No sign-in is waiting for this code");
    return this.kept.verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    // PKCE S256 is required: a server whose metadata does not say it takes it is refused (the MCP authorization
    // spec's security considerations), rather than sent a challenge it may ignore.
    const methods = state.authorizationServerMetadata?.code_challenge_methods_supported;
    if (methods === undefined || !methods.includes("S256"))
      throw new SignInRefusal(
        "The app's sign-in server does not say it supports PKCE (S256), which a sign-in here requires",
      );
    this.staged.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.kept.discovery;
  }
}

/** The words of an error the SDK or a provider gave, for a person. */
const words = (error: unknown): string => {
  if (error instanceof OAuthError) return error.message || error.code;
  return error instanceof Error ? error.message : String(error);
};

/** What a person's **Authenticate**, **Reconnect** or **Add Another Account** asks for. */
export type SignInStart = {
  readonly app: string;
  readonly account?: string;
  readonly label?: string;
  readonly by: string;
  /** The origin the person reached the workspace at: the redirect URI is on it. */
  readonly origin: string;
  readonly selector: WorkspaceSelector;
  readonly card?: string;
};

/**
 * What the MCP server's own challenge names (RFC 9728 §5.1): the protected resource metadata URL and the scope it asks
 * for. A server may serve its metadata only at the URL its `WWW-Authenticate` names, so a sign-in asks it first, as a
 * client without a token does, and the SDK's well-known paths are only the fallback.
 */
async function challengeOf(
  fetcher: FetchLike,
  url: string,
): Promise<{ readonly resourceMetadataUrl?: URL; readonly scope?: string }> {
  try {
    const response = await fetcher(
      new Request(url, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: CLIENT_NAME, version: "1" },
          },
        }),
        redirect: "manual",
      }),
    );
    await response.body?.cancel();
    if (response.status !== 401 && response.status !== 403) return {};
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
    return {
      ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
      ...(scope === undefined ? {} : { scope }),
    };
  } catch {
    // A server that does not answer leaves discovery to the well-known paths, whose failure names the cause.
    return {};
  }
}

const scopesOf = (...values: (string | undefined)[]): string | undefined => {
  const scopes = new Set(
    values
      .flatMap((value) => ((value?.length ?? 0) <= 2048 ? (value ?? "").split(" ") : []))
      .filter((token) => /^[!-!#-\[\]-~]+$/u.test(token)),
  );
  return scopes.size === 0 ? undefined : [...scopes].join(" ");
};

/** Starts a sign-in: the start link the person's browser opens, and the record it keeps until then. */
export async function startSignIn(
  host: OAuthHost,
  start: SignInStart,
): Promise<{ readonly id: string; readonly url: string }> {
  const now = (host.now ?? Date.now)();
  const app = ((await host.harness.snapshot(Apps, host.context))?.apps ?? []).find(
    (each) => each.id === start.app,
  );
  if (app === undefined) throw new SignInRefusal("No such app");
  const url = serverUrl(app, host.catalog);
  if (url === undefined || signInOf(app, host.catalog) !== "oauth")
    throw new SignInRefusal(`${app.title} does not sign in with its provider`);
  const previous = app.accounts.find((each) => each.id === start.account);
  if (start.account !== undefined && previous === undefined)
    throw new SignInRefusal("No such account");
  const label = (start.label ?? "").trim();
  if (label.length > 40) throw new SignInRefusal("A label is a word or two, such as work");
  // A bot picks an account by its label, so two accounts of one app never share one.
  if (
    label !== "" &&
    app.accounts.some((each) => each.label === label && each.id !== start.account)
  )
    throw new SignInRefusal(`${app.title} already has an account labelled ${label}`);
  if (start.account === undefined && app.accounts.length >= MAX_ACCOUNTS_PER_APP)
    throw new SignInRefusal(`${app.title} already has ${MAX_ACCOUNTS_PER_APP} accounts`);
  const redirectUri = `${start.origin}${CALLBACK_PATH}`;
  const state = `${selectorTag(start.selector)}.${randomHex(32)}`;
  const own = await customClient(host, app);
  let provider: SignInProvider;
  let result: string;
  try {
    const challenge = await challengeOf(host.fetch, url);
    const expandedScope =
      previous?.auth === "oauth" && previous.requiredScope !== undefined
        ? scopesOf(
            challenge.scope,
            (await openTokenSet(host.box, previous)).scope,
            previous.requiredScope,
          )
        : undefined;
    const scope = expandedScope ?? challenge.scope;
    provider = new SignInProvider(
      host,
      redirectUri,
      own,
      state,
      expandedScope === undefined ? {} : { scope: expandedScope },
    );
    result = await auth(provider, {
      ...challenge,
      serverUrl: url,
      fetchFn: sdkFetch(host.fetch),
      ...(scope === undefined ? {} : { scope }),
    });
  } catch (error) {
    if (error instanceof SignInRefusal) throw error;
    throw new SignInRefusal(`${app.title}'s sign-in could not start: ${words(error)}`);
  }
  const { authorizeUrl, verifier, discovery, client } = provider.staged;
  if (
    result !== "REDIRECT" ||
    authorizeUrl === undefined ||
    verifier === undefined ||
    discovery === undefined
  )
    throw new SignInRefusal(`${app.title}'s sign-in server did not ask for a sign-in`);
  const id = `${selectorTag(start.selector)}.${randomHex(16)}`;
  const chosen = own ?? client?.info;
  const requestedScope = authorizeUrl.searchParams.get("scope");
  const record: SignInRecord = {
    id,
    state: await sha256(state),
    app: app.id,
    ...(start.account === undefined ? {} : { account: start.account }),
    label,
    by: start.by,
    redirectUri,
    authorizeUrl: authorizeUrl.href,
    verifier: await host.box.seal(`sign-in:${id}`, verifier),
    ...(chosen === undefined
      ? {}
      : { client: await host.box.seal(`sign-in:${id}:client`, JSON.stringify(chosen)) }),
    discovery: JSON.parse(JSON.stringify(discovery)) as JsonObject,
    ...(start.card === undefined ? {} : { card: start.card }),
    expiresAt: now + SIGN_IN_MS,
    at: now,
  };
  // Kept even when it is this deployment's document: the callback hands the SDK the client the sign-in started with.
  const sealedClient =
    client === undefined || client.cached === true
      ? undefined
      : {
          issuer: client.issuer,
          redirectUri,
          info: await host.box.seal(
            clientAad(client.issuer, redirectUri),
            JSON.stringify(client.info),
          ),
          ...(requestedScope === null ? {} : { scope: requestedScope }),
          at: now,
        };
  await host.harness.commit(async (tx) => {
    const doc = await tx.doc(SignIns);
    doc.signIns = doc.signIns.filter((each) => each.expiresAt > now);
    if (doc.signIns.length >= MAX_OPEN_SIGN_INS)
      throw new SignInRefusal(`${MAX_OPEN_SIGN_INS} sign-ins already wait; finish one first`);
    doc.signIns.push(record);
    if (sealedClient !== undefined) {
      const clients = await tx.doc(OAuthClients);
      clients.clients = clients.clients.filter(
        (each) => !(each.issuer === sealedClient.issuer && each.redirectUri === redirectUri),
      );
      clients.clients.push(sealedClient);
    }
  }, host.context);
  return { id, url: `${start.origin}${START_PATH}${id}` };
}

/**
 * The start link opened in a browser: binds that browser to the sign-in with a fresh cookie, and answers where to send
 * it. Opening it again (**Reopen**) binds the browser that opened it last.
 */
export async function openSignIn(
  host: OAuthHost,
  id: string,
): Promise<
  | { readonly location: string; readonly cookie: string; readonly name: string }
  | { readonly error: string }
> {
  const now = (host.now ?? Date.now)();
  const cookie = randomHex(32);
  const hash = await sha256(cookie);
  const found = await host.harness.commit(async (tx) => {
    const doc = await tx.doc(SignIns);
    const index = doc.signIns.findIndex((each) => each.id === id);
    const record = doc.signIns[index];
    if (record === undefined) return undefined;
    if (record.expiresAt <= now) {
      doc.signIns.splice(index, 1);
      return undefined;
    }
    doc.signIns[index] = { ...record, cookie: hash };
    return { location: record.authorizeUrl, name: cookieName(record.state) };
  }, host.context);
  return found === undefined
    ? { error: "This sign-in link has expired. Start it again from the app." }
    : { ...found, cookie };
}

/** What the provider sent the browser back with. */
export type Callback = {
  readonly state: string;
  readonly code?: string;
  readonly iss?: string;
  readonly error?: string;
  readonly errorDescription?: string;
  /** The sign-in cookies the browser sent, by name. */
  readonly cookies: Readonly<Record<string, string>>;
};

export type CallbackOutcome =
  | {
      readonly kind: "connected";
      readonly record: SignInRecord;
      readonly app: string;
      readonly title: string;
      readonly account: string;
      readonly who: string;
    }
  | {
      readonly kind: "failed";
      readonly record?: SignInRecord;
      readonly title?: string;
      readonly error: string;
    };

/** The provider's name for who signed in: an OpenID id token's claims, or what the token response says of them. */
export function whoSignedIn(tokens: Record<string, unknown>): string {
  const pick = (value: unknown): string | undefined => {
    if (typeof value !== "object" || value === null) return undefined;
    for (const key of ["email", "preferred_username", "login", "username", "name"]) {
      const found = Reflect.get(value, key);
      if (typeof found === "string" && found.trim() !== "") return found.trim();
    }
    return undefined;
  };
  const idToken = tokens.id_token;
  if (typeof idToken === "string") {
    try {
      const payload = idToken.split(".")[1] ?? "";
      const json = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
      const claims = pick(JSON.parse(json));
      if (claims !== undefined) return claims;
    } catch {
      // A token whose claims do not parse names nobody.
    }
  }
  for (const key of ["user", "account", "owner", "viewer"]) {
    const found = pick(tokens[key]);
    if (found !== undefined) return found;
  }
  const direct = pick(tokens);
  if (direct !== undefined) return direct;
  for (const key of ["workspace_name", "team_name", "organization_name"]) {
    const found = tokens[key];
    if (typeof found === "string" && found !== "") return found;
  }
  return "";
}

/**
 * The provider sent the browser back: checks and spends the sign-in, exchanges the code, and seals the token set into
 * the account (a new one, the one a **Reconnect** named, or the one account of an app that takes one). The caller
 * lists the server's tools and wakes what waits on the app.
 */
export async function finishSignIn(host: OAuthHost, callback: Callback): Promise<CallbackOutcome> {
  const now = (host.now ?? Date.now)();
  const stateHash = await sha256(callback.state);
  const sent = callback.cookies[cookieName(stateHash)];
  const cookieHash = sent === undefined ? undefined : await sha256(sent);
  // The record is spent before anything else: a state works once, whatever follows.
  const spent = await host.harness.commit(async (tx) => {
    const doc = await tx.doc(SignIns);
    const index = doc.signIns.findIndex((each) => each.state === stateHash);
    const record = doc.signIns[index];
    if (record === undefined)
      return { error: "This sign-in is unknown or was already used.", record: undefined };
    if (record.cookie === undefined || record.cookie !== cookieHash)
      return {
        error:
          "This sign-in was started in another browser. Start it again from the app, in this browser.",
        record: undefined,
      };
    doc.signIns.splice(index, 1);
    if (record.expiresAt <= now)
      return {
        error: "This sign-in took more than 10 minutes. Start it again from the app.",
        record: plain(record) as SignInRecord,
      };
    return { error: undefined, record: plain(record) as SignInRecord };
  }, host.context);
  if (spent.error !== undefined || spent.record === undefined)
    return {
      kind: "failed",
      error: spent.error ?? "This sign-in is unknown.",
      ...(spent.record === undefined ? {} : { record: spent.record }),
    };
  const record = spent.record;
  const app = ((await host.harness.snapshot(Apps, host.context))?.apps ?? []).find(
    (each) => each.id === record.app,
  );
  if (app === undefined)
    return { kind: "failed", record, error: "The app was removed while it signed in." };
  const failed = (error: string): CallbackOutcome => ({
    kind: "failed",
    record,
    title: app.title,
    error,
  });
  if (callback.error !== undefined)
    return failed(
      callback.errorDescription === undefined || callback.errorDescription === ""
        ? `${app.title} said: ${callback.error}`
        : `${app.title} said: ${callback.errorDescription}`,
    );
  if (callback.code === undefined || callback.code === "")
    return failed(`${app.title} sent no authorization code.`);
  const url = serverUrl(app, host.catalog);
  if (url === undefined) return failed(`${app.title} has no server to sign in to.`);
  const own =
    record.client === undefined
      ? await customClient(host, app)
      : (JSON.parse(
          await host.box.open(`sign-in:${record.id}:client`, record.client),
        ) as OAuthClientInformationMixed);
  const provider = new SignInProvider(host, record.redirectUri, own, undefined, {
    verifier: await host.box.open(`sign-in:${record.id}`, record.verifier),
    discovery: discoveryOf(record),
  });
  try {
    const result = await auth(provider, {
      serverUrl: url,
      authorizationCode: callback.code,
      ...(callback.iss === undefined ? {} : { iss: callback.iss }),
      fetchFn: sdkFetch(host.fetch),
    });
    if (result !== "AUTHORIZED") return failed(`${app.title} did not sign in.`);
  } catch (error) {
    return failed(`${app.title}'s sign-in did not finish: ${words(error)}`);
  }
  const tokens = provider.staged.tokens;
  const discovery = discoveryOf(record);
  const metadata = discovery.authorizationServerMetadata as
    | (AuthorizationServerMetadata & {
        revocation_endpoint?: string;
        revocation_endpoint_auth_methods_supported?: string[];
      })
    | undefined;
  const client = own ?? (await provider.clientInformation({ issuer: metadata?.issuer ?? "" }));
  if (tokens === undefined || metadata === undefined || client === undefined)
    return failed(`${app.title} gave no token.`);
  const grantedScope = tokens.scope ?? new URL(record.authorizeUrl).searchParams.get("scope");
  const set: TokenSet = {
    access_token: tokens.access_token,
    ...(tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token }),
    ...(tokens.token_type === undefined ? {} : { token_type: tokens.token_type }),
    ...(grantedScope === null ? {} : { scope: grantedScope }),
    ...(tokens.expires_in === undefined ? {} : { expires_at: now + tokens.expires_in * 1000 }),
    issuer: metadata.issuer,
    authorization_server: discovery.authorizationServerUrl,
    ...(discovery.resourceMetadata?.resource === undefined
      ? {}
      : { resource: discovery.resourceMetadata.resource }),
    client: {
      client_id: client.client_id,
      ...("client_secret" in client && typeof client.client_secret === "string"
        ? { client_secret: client.client_secret }
        : {}),
    },
    metadata: {
      issuer: metadata.issuer,
      token_endpoint: metadata.token_endpoint,
      ...(metadata.revocation_endpoint === undefined
        ? {}
        : { revocation_endpoint: metadata.revocation_endpoint }),
      ...(metadata.token_endpoint_auth_methods_supported === undefined
        ? {}
        : {
            token_endpoint_auth_methods_supported: metadata.token_endpoint_auth_methods_supported,
          }),
      ...(metadata.revocation_endpoint_auth_methods_supported === undefined
        ? {}
        : {
            revocation_endpoint_auth_methods_supported:
              metadata.revocation_endpoint_auth_methods_supported,
          }),
    },
  };
  const who = whoSignedIn(tokens as unknown as Record<string, unknown>);
  const many =
    host.catalog.find((entry) => entry.id === app.catalog)?.accounts === "many" ||
    app.custom !== undefined;
  // A new account of an app that takes one replaces the one it has (Gmail's rule); a Reconnect replaces its own.
  const replaced = record.account ?? (many ? undefined : app.accounts[0]?.id);
  const id = replaced ?? recordId("acc");
  const secret = await host.box.seal(`account:${id}`, JSON.stringify(set));
  const account: AppAccount = {
    id,
    label: record.label || (app.accounts.find((each) => each.id === replaced)?.label ?? ""),
    who,
    auth: "oauth",
    status: "connected",
    secret,
    ...(set.expires_at === undefined ? {} : { expiresAt: set.expires_at }),
    by: record.by,
    at: now,
  };
  const committed = await host.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const current = doc.apps.find((each) => each.id === app.id);
    if (current === undefined) return false;
    const index = current.accounts.findIndex((each) => each.id === id);
    if (index !== -1) current.accounts[index] = account;
    else if (current.accounts.length >= MAX_ACCOUNTS_PER_APP) return "full";
    else current.accounts.push(account);
    return "saved";
  }, host.context);
  if (committed === false) return failed("The app was removed while it signed in.");
  if (committed === "full")
    return failed(`${app.title} already has ${MAX_ACCOUNTS_PER_APP} accounts; remove one first.`);
  return { kind: "connected", record, app: app.id, title: app.title, account: id, who };
}

/** An account the provider refused for good: the person signs in again with **Reconnect**. */
export class SignInAgain extends Error {
  readonly title: string;
  constructor(title: string) {
    super(
      `${title} needs the person to sign in again: ask them to choose Reconnect on it in Connect apps`,
    );
    this.title = title;
  }
}

/** Opens an OAuth account's token set. */
export async function openTokenSet(
  box: SecretBox,
  account: Pick<AppAccount, "id" | "legacy" | "secret">,
) {
  return JSON.parse(await box.open(accountAad(account), account.secret)) as TokenSet;
}

const clientAuthentication = (
  set: TokenSet,
  methods: readonly string[] | undefined,
  body: URLSearchParams,
  headers: Headers,
) => {
  body.set("client_id", set.client.client_id);
  const secret = set.client.client_secret;
  if (secret === undefined) return;
  if (methods === undefined || methods.includes("client_secret_basic")) {
    body.delete("client_id");
    headers.set(
      "Authorization",
      `Basic ${btoa(`${encodeURIComponent(set.client.client_id)}:${encodeURIComponent(secret)}`)}`,
    );
  } else body.set("client_secret", secret);
};

/**
 * Revokes an OAuth account's tokens at the provider (RFC 7009): its refresh token, which ends the grant, then its access
 * token. A provider with no revocation endpoint, or one that does not answer within a few seconds, is left alone: the
 * caller deletes the account either way.
 */
export async function revokeAccount(
  box: SecretBox,
  account: Pick<AppAccount, "id" | "legacy" | "secret" | "auth">,
  fetcher: FetchLike,
): Promise<boolean> {
  if (account.auth !== "oauth") return false;
  let set: TokenSet;
  try {
    set = await openTokenSet(box, account);
  } catch {
    return false;
  }
  const endpoint = set.metadata.revocation_endpoint;
  if (endpoint === undefined) return false;
  let revoked = false;
  for (const [token, hint] of [
    [set.refresh_token, "refresh_token"],
    [set.access_token, "access_token"],
  ] as const) {
    if (token === undefined) continue;
    const body = new URLSearchParams({ token, token_type_hint: hint });
    const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
    clientAuthentication(
      set,
      set.metadata.revocation_endpoint_auth_methods_supported ??
        set.metadata.token_endpoint_auth_methods_supported,
      body,
      headers,
    );
    try {
      const response = await fetcher(
        new Request(endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(REVOKE_MS),
        }),
      );
      await response.body?.cancel();
      revoked ||= response.ok;
    } catch {
      // The provider did not answer: the tokens are deleted here all the same.
    }
  }
  return revoked;
}

/**
 * The Session's OAuth tokens, kept fresh on use. One refresh per account at a time: a Durable Object lets other events
 * in while it awaits a `fetch`, so two requests could both spend one rotating refresh token, and the second would be
 * refused. The refresh in flight is kept as a promise per account, which every request for that account awaits; it
 * reads the stored token set again inside it, and commits the new one, a rotated refresh token with it, before it
 * resolves. The map is memory: an eviction between the provider's answer and the commit loses a rotated refresh token,
 * and the next request tries the spent one once (ADR 0002, "Refreshed on use, in the Session").
 */
export function oauthTokens(host: OAuthHost): TokenSource {
  const inFlight = new Map<string, Promise<string>>();
  const now = () => (host.now ?? Date.now)();

  const accountOf = async (signer: Signer) => {
    const app = ((await host.harness.snapshot(Apps, host.context))?.apps ?? []).find(
      (each) => each.id === signer.app,
    );
    const account = app?.accounts.find((each) => each.id === signer.account);
    return { app, account };
  };

  const disconnect = async (signer: Signer, scope?: string) => {
    await host.harness.commit(async (tx) => {
      const doc = await tx.doc(Apps);
      const account = doc.apps
        .find((each) => each.id === signer.app)
        ?.accounts.find((each) => each.id === signer.account);
      if (account?.auth === "oauth") {
        account.status = "disconnected";
        const required = scopesOf(account.requiredScope, scope);
        if (required !== undefined) account.requiredScope = required;
      }
    }, host.context);
  };

  const refresh = (signer: Signer, force: boolean): Promise<string> => {
    const key = signer.account ?? signer.app;
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    const work = (async () => {
      const { account } = await accountOf(signer);
      if (account === undefined || account.auth !== "oauth") throw new SignInAgain(signer.title);
      // Another request refreshed it while this one waited: its token is the one to use.
      const fresh = account.expiresAt === undefined || account.expiresAt - now() > REFRESH_AHEAD_MS;
      const set = await openTokenSet(host.box, account);
      if (!force && fresh) return set.access_token;
      if (account.status === "disconnected") throw new SignInAgain(signer.title);
      if (set.refresh_token === undefined) {
        // Nothing renews it: it works until it expires, and then the person signs in again.
        if (!force && account.expiresAt !== undefined && account.expiresAt > now())
          return set.access_token;
        await disconnect(signer);
        throw new SignInAgain(signer.title);
      }
      let next: OAuthTokens;
      try {
        next = await refreshAuthorization(set.authorization_server, {
          metadata: set.metadata as unknown as AuthorizationServerMetadata,
          clientInformation: set.client,
          refreshToken: set.refresh_token,
          ...(set.resource === undefined ? {} : { resource: set.resource }),
          fetchFn: sdkFetch(host.fetch),
        });
      } catch (error) {
        if (
          error instanceof OAuthError &&
          (error.code === OAuthErrorCode.InvalidGrant ||
            error.code === OAuthErrorCode.InvalidClient ||
            error.code === OAuthErrorCode.UnauthorizedClient)
        ) {
          await disconnect(signer);
          throw new SignInAgain(signer.title);
        }
        throw error;
      }
      const at = now();
      const updated: TokenSet = {
        ...set,
        access_token: next.access_token,
        ...(next.refresh_token === undefined ? {} : { refresh_token: next.refresh_token }),
        ...(next.scope === undefined ? {} : { scope: next.scope }),
        ...(next.expires_in === undefined
          ? { expires_at: undefined }
          : { expires_at: at + next.expires_in * 1000 }),
      };
      const secret = await host.box.seal(`account:${account.id}`, JSON.stringify(updated));
      await host.harness.commit(async (tx) => {
        const doc = await tx.doc(Apps);
        const stored = doc.apps
          .find((each) => each.id === signer.app)
          ?.accounts.find((each) => each.id === account.id);
        if (stored === undefined) return;
        stored.secret = secret;
        stored.status = "connected";
        delete stored.legacy;
        if (updated.expires_at === undefined) delete stored.expiresAt;
        else stored.expiresAt = updated.expires_at;
      }, host.context);
      return updated.access_token;
    })();
    inFlight.set(key, work);
    void work.then(
      () => inFlight.delete(key),
      () => inFlight.delete(key),
    );
    return work;
  };

  return {
    async access(signer) {
      if (signer.sign.kind !== "oauth") throw new Error("Not an OAuth account");
      const expiresAt = signer.sign.expiresAt;
      if (expiresAt !== undefined && expiresAt - now() <= REFRESH_AHEAD_MS)
        return refresh(signer, false);
      const running = inFlight.get(signer.account ?? signer.app);
      if (running !== undefined) return running;
      const { account } = await accountOf(signer);
      if (account === undefined) throw new SignInAgain(signer.title);
      if (account.status === "disconnected") throw new SignInAgain(signer.title);
      return (await openTokenSet(host.box, account)).access_token;
    },
    async refused(signer) {
      try {
        await refresh(signer, true);
        return true;
      } catch (error) {
        if (error instanceof SignInAgain) return false;
        throw error;
      }
    },
    async disconnect(signer) {
      await disconnect(signer);
    },
    async requireScopes(signer, scope) {
      await disconnect(signer, scope);
    },
  };
}
