import type { Context } from "@earendil-works/chord/context";
import { map, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  defineExtension,
  type DocumentReader,
  type Harness,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import type { Outward } from "./approvals.ts";
import { Apps, appStatus, type InstalledApp, serverUrl, signersOf } from "./apps.ts";
import { CATALOG, type CatalogEntry, catalogEntry, listedEntries } from "./catalog.ts";
import { isLocalHost, MAX_FETCH_BYTES } from "./fetch.ts";
import type { SecretBox } from "./secrets.ts";

/**
 * Signing: the one place a credential meets a request (docs/adr/0002-connectors.md, "Signing stays one path"). The
 * workspace's apps (src/apps.ts) hold their accounts' credentials sealed; each account, and a custom connector's HTTP
 * headers, is a {@link Signer} with a scope: a whole host (a pasted token) or a URL prefix (an OAuth token, which is
 * bound to its MCP server). A request is signed by the signer with the most specific scope that contains its URL, so a
 * server's own token wins under its path and a host-wide token signs the rest of the host. The Worker adds the
 * credential as the request leaves ({@link signRequest}): `http_request`, an MCP server's calls, and the computer's
 * reads through the sandbox Worker's egress. Nothing else ever sees it, as Grok Bot promises ("OAuth tokens are held
 * on Cursor's connector backend, and the Bot invokes tools without receiving them",
 * https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app).
 */

/** Where a signer's credential goes: the hosts it names exactly, or the URLs under one prefix. */
export type SignerScope = { readonly hosts: readonly string[] } | { readonly prefix: string };

/** One credential of the workspace, as it signs requests. Host code only: never returned to a model. */
export type Signer = {
  /** The app it belongs to. */
  readonly app: string;
  /** The account it is; absent for a custom connector's HTTP headers. */
  readonly account?: string;
  /** The app's name, as a person and a bot read it. */
  readonly title: string;
  /** The catalog entry of its app, or undefined for a custom connector. */
  readonly catalog: string | undefined;
  readonly scope: SignerScope;
  readonly sign:
    | {
        readonly kind: "token";
        readonly header: string;
        readonly prefix: string;
        readonly secret: string;
        readonly aad: string;
      }
    | {
        readonly kind: "oauth";
        readonly secret: string;
        readonly aad: string;
        readonly expiresAt?: number;
      }
    | { readonly kind: "headers"; readonly secret: string; readonly aad: string };
};

/** Why a connector could not be added, in words a person or the model reads. */
export class ConnectorRefusal extends Error {}

/** The longest credential a pasted token keeps: a token or a key, not a document. */
export const MAX_CREDENTIAL_CHARACTERS = 4_096;
/** The largest body one `http_request` sends. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** How long one `http_request` may take, body included. */
export const MAX_REQUEST_MILLISECONDS = 30_000;

export const HTTP_REQUEST_TOOL_NAME = "http_request";
export const REQUEST_APP_TOOL_NAME = "request_app";

const HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u;
/** Headers a credential may not go in: the ones that would change where or how the request goes, not who sends it. */
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "cookie",
  "connection",
]);

/** A host as a connector keeps it: a public DNS name, lowercase, with no scheme, port or path. */
export function connectorHost(input: string): string {
  const host = input.trim().toLowerCase().replace(/\.$/u, "");
  if (!HOST.test(host) || isLocalHost(host))
    throw new ConnectorRefusal(
      `"${input}" is not a public host name such as api.example.com: name the host alone, with no https:// or path`,
    );
  return host;
}

/** A header a credential may go in, or the reason it may not. */
export function credentialHeaderName(input: string): string {
  const header = input.trim();
  if (!HEADER.test(header) || RESERVED_HEADERS.has(header.toLowerCase()))
    throw new ConnectorRefusal(`"${input}" is not a header a credential can go in`);
  return header;
}

/** A pasted token or key, trimmed, or the reason it is not one. */
export function credentialText(input: string): string {
  const credential = input.trim();
  if (credential === "") throw new ConnectorRefusal("A connector needs its token or key");
  if (credential.length > MAX_CREDENTIAL_CHARACTERS)
    throw new ConnectorRefusal(`A token is ${MAX_CREDENTIAL_CHARACTERS} characters at most`);
  if (/[\r\n]/u.test(credential))
    throw new ConnectorRefusal("A token is one line: it goes in a header");
  return credential;
}

/** What precedes a credential in its header: `Bearer ` for `Authorization`, nothing otherwise, unless given. */
export function credentialPrefix(header: string, input: string | undefined): string {
  const prefix = input ?? (header.toLowerCase() === "authorization" ? "Bearer " : "");
  if (prefix.length > 40 || /[\r\n]/u.test(prefix))
    throw new ConnectorRefusal("The prefix is a short word such as Bearer");
  return prefix;
}

/**
 * How specific `scope` is for `url`, or undefined when it does not contain it: a prefix beats a host, and a longer
 * prefix a shorter one. Host-wide credentials sign only HTTPS on the default port.
 */
function specificity(scope: SignerScope, url: URL): number | undefined {
  if (url.protocol !== "https:") return undefined;
  if ("hosts" in scope)
    return url.port === "" && scope.hosts.includes(url.hostname.toLowerCase()) ? 1 : undefined;
  let prefix: URL;
  try {
    prefix = new URL(scope.prefix);
  } catch {
    return undefined;
  }
  if (prefix.origin !== url.origin) return undefined;
  const path = prefix.pathname;
  const under =
    url.pathname === path ||
    url.pathname.startsWith(path.endsWith("/") ? path : `${path}/`) ||
    (path.endsWith("/") && url.pathname === path.slice(0, -1));
  return under ? 2 + path.length : undefined;
}

/**
 * The signers of `url`: the account of the most specific scope that contains it (the one asked for, else the app's
 * default, which the list gives first), and its app's HTTP headers at the same scope. Empty when nothing signs it.
 */
export function signersFor(
  signers: readonly Signer[],
  url: URL,
  account?: string,
): readonly Signer[] {
  let best = 0;
  let matched: Signer[] = [];
  for (const signer of signers) {
    const score = specificity(signer.scope, url);
    if (score === undefined || score < best) continue;
    if (score > best) {
      best = score;
      matched = [];
    }
    matched.push(signer);
  }
  if (matched.length === 0) return [];
  const accounts = matched.filter((signer) => signer.account !== undefined);
  const chosen =
    (account === undefined ? undefined : accounts.find((signer) => signer.account === account)) ??
    accounts[0];
  const app = chosen?.app ?? matched[0]!.app;
  return matched.filter(
    (signer) => signer.app === app && (signer.account === undefined || signer === chosen),
  );
}

/** The account signer of `url`, without the headers beside it. */
export function signerFor(
  signers: readonly Signer[],
  url: URL,
  account?: string,
): Signer | undefined {
  return signersFor(signers, url, account).find((signer) => signer.account !== undefined);
}

/** An OAuth account's access token, as the Session keeps it fresh (src/oauth.ts). */
export interface TokenSource {
  /** The access token, refreshed first when it is within a minute of its expiry. */
  access(signer: Signer, context?: Context): Promise<string>;
  /**
   * The resource answered 401 to a token that should have been valid: refreshes it once and answers true when a new
   * one is worth a try, or sets the account **Disconnected** and answers false.
   */
  refused(signer: Signer, context?: Context): Promise<boolean>;
  /** The resource refused a token fresh from a refresh too: the account is **Disconnected**. */
  disconnect(signer: Signer, context?: Context): Promise<void>;
  /** A tool asked for permissions missing from the account’s grant. Reconnect requests those scopes. */
  requireScopes(signer: Signer, scope: string): Promise<void>;
}

/** What opens the workspace's credentials: its box, and the Session's OAuth tokens. */
export type Credentials = { readonly box: SecretBox; readonly tokens?: TokenSource };

/** A header that signs a request on its way out. Host code only: never returned to a model or the computer. */
export type Signature = { readonly name: string; readonly value: string };

/** The headers a signer adds, and the credentials in them, which no answer a bot reads may echo. */
export type Opened = {
  readonly headers: readonly Signature[];
  readonly secrets: readonly string[];
};

/** Opens one signer's credential into the headers it adds. */
export async function openSigner(
  signer: Signer,
  credentials: Credentials,
  context?: Context,
): Promise<Opened> {
  const sign = signer.sign;
  if (sign.kind === "token") {
    const credential = await credentials.box.open(sign.aad, sign.secret);
    return {
      headers: [{ name: sign.header, value: `${sign.prefix}${credential}` }],
      secrets: [credential],
    };
  }
  if (sign.kind === "headers") {
    const pairs = JSON.parse(await credentials.box.open(sign.aad, sign.secret)) as [
      string,
      string,
    ][];
    return {
      headers: pairs.map(([name, value]) => ({ name, value })),
      secrets: pairs.map(([, value]) => value),
    };
  }
  if (credentials.tokens === undefined)
    throw new Error(`${signer.title} signs in with OAuth, which this workspace cannot use here`);
  const token = await credentials.tokens.access(signer, context);
  return { headers: [{ name: "Authorization", value: `Bearer ${token}` }], secrets: [token] };
}

async function openAll(
  signers: readonly Signer[],
  credentials: Credentials,
  context?: Context,
): Promise<Opened> {
  const opened = await Promise.all(
    signers.map((signer) => openSigner(signer, credentials, context)),
  );
  return {
    headers: opened.flatMap((each) => each.headers),
    secrets: opened.flatMap((each) => each.secrets),
  };
}

/** Where git's smart HTTP transport goes on GitHub: `/<owner>/<repo>[.git]/info/refs`, `/git-upload-pack`, `/git-receive-pack`. */
const GITHUB_GIT_PATH = /^\/[^/]+\/[^/]+\/(?:info\/refs|git-upload-pack|git-receive-pack)$/u;

/**
 * The GitHub app's token that signs `url` as git's transport: a clone, fetch or push over https on github.com. Git
 * sends the token as a password (`x-access-token`), not as the REST API's bearer token.
 */
function gitSignerFor(signers: readonly Signer[], url: URL): Signer | undefined {
  if (url.protocol !== "https:" || url.port !== "" || url.hostname.toLowerCase() !== "github.com")
    return undefined;
  if (!GITHUB_GIT_PATH.test(url.pathname)) return undefined;
  return signers.find((signer) => signer.catalog === "github" && signer.sign.kind === "token");
}

/**
 * How `url` is signed as it leaves the workspace: the headers of its signers, or, for git's transport on github.com,
 * the GitHub token as git sends it. Empty when nothing signs it.
 */
export async function signatureFor(
  signers: readonly Signer[],
  credentials: Credentials,
  url: URL,
  account?: string,
  context?: Context,
): Promise<Opened & { readonly signers: readonly Signer[] }> {
  const matched = signersFor(signers, url, account);
  if (matched.length > 0)
    return { ...(await openAll(matched, credentials, context)), signers: matched };
  const git = gitSignerFor(signers, url);
  if (git === undefined) return { headers: [], secrets: [], signers: [] };
  const { secrets } = await openSigner(git, credentials, context);
  const token = secrets[0] ?? "";
  return {
    headers: [{ name: "Authorization", value: `Basic ${btoa(`x-access-token:${token}`)}` }],
    secrets: [token],
    signers: [git],
  };
}

/** The hosts a request from the computer may be signed for: every pasted token's, and github.com for git. */
export function signedHosts(signers: readonly Signer[]): string[] {
  const hosts = new Set<string>();
  for (const signer of signers) {
    if (signer.sign.kind !== "token" || !("hosts" in signer.scope)) continue;
    for (const host of signer.scope.hosts) hosts.add(host);
    if (signer.catalog === "github") hosts.add("github.com");
  }
  return [...hosts];
}

/**
 * The request as it leaves the workspace: signed by its signers, when it has any, and unchanged otherwise. The Worker's
 * own requests (`http_request`, an MCP server's) take it here, and the computer's through the Session's `signEgress`,
 * which the sandbox Worker's egress asks for each request of a workspace's sandboxes (src/sandbox/egress.ts).
 */
export async function signRequest(
  request: Request,
  signers: readonly Signer[],
  credentials: Credentials,
  account?: string,
): Promise<Request> {
  const { headers } = await signatureFor(signers, credentials, new URL(request.url), account);
  if (headers.length === 0) return request;
  const signed = new Request(request);
  for (const header of headers) signed.headers.set(header.name, header.value);
  return signed;
}

/**
 * What the computer's egress learns from the Session for one request: the hosts the workspace signs now, which the
 * egress keeps for a few seconds so a request to any other host does not wake the Session, and the header for this
 * request when the egress signs it.
 */
export type EgressAnswer = {
  readonly hosts: readonly string[];
  readonly signature?: Signature;
};

/**
 * Git's smart HTTP transport (https://git-scm.com/docs/http-protocol): the discovery of a clone, fetch or push
 * (`…/info/refs?service=git-upload-pack|git-receive-pack`) and the pack it then sends (`…/git-upload-pack`,
 * `…/git-receive-pack`).
 */
function gitTransport(url: URL): boolean {
  if (/\/git-(?:upload|receive)-pack$/u.test(url.pathname)) return true;
  const service = url.searchParams.get("service");
  return (
    url.pathname.endsWith("/info/refs") &&
    (service === "git-upload-pack" || service === "git-receive-pack")
  );
}

/**
 * Whether the computer's egress signs a request: a read (a GET or HEAD, and on Slack's host only its reading
 * methods, as for `http_request`), or git's transport, so git on the computer clones and pushes. Anything else leaves
 * unsigned and the service refuses it: a program on the computer runs without approval, so a write that acts as the
 * person who connected the app goes through `http_request`, which asks a person first, and never through the computer.
 */
export function egressSigns(method: string, url: URL): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD") return readsOnly(url.href);
  return gitTransport(url);
}

/**
 * The egress's answer: only a pasted token signs the computer's requests, with its app's default account. An OAuth
 * token is bound to its MCP server, which the Worker calls, never the computer.
 */
export async function egressAnswer(
  signers: readonly Signer[],
  credentials: Credentials,
  url: string,
  method: string,
): Promise<EgressAnswer> {
  const hostSigners = signers.filter(
    (signer) => signer.sign.kind === "token" && "hosts" in signer.scope,
  );
  const parsed = new URL(url);
  const opened = egressSigns(method, parsed)
    ? await signatureFor(hostSigners, credentials, parsed)
    : undefined;
  const signature = opened?.headers[0];
  return { hosts: signedHosts(hostSigners), ...(signature === undefined ? {} : { signature }) };
}

/** What the Worker's own requests go through. Tests pass a stub, so nothing in them reaches the internet. */
export type FetchLike = (request: Request) => Promise<Response>;

/**
 * A fetch that signs each request with the workspace's signers as they are now: an account removed a moment ago signs
 * nothing more. `account` picks one of an app's accounts; its default otherwise. An OAuth token the resource refuses
 * is refreshed once and the request sent again ({@link TokenSource.refused}). It follows no redirect: a credential in a
 * custom header (an MCP server's `X-API-Key`) would follow one to any host, since only `Authorization` is dropped on a
 * cross-origin redirect. A redirect fails the call, naming where it pointed, so a person gives the server's final
 * address instead.
 */
export function signingFetch(
  read: () => Promise<readonly Signer[]>,
  credentials: Credentials,
  fetcher: FetchLike = (request) => fetch(request),
  account?: string,
  sent?: Set<string>,
): FetchLike {
  return async (request) => {
    const url = new URL(request.url);
    const send = async (signers: readonly Signer[], original: Request) => {
      const {
        headers,
        secrets,
        signers: used,
      } = await signatureFor(signers, credentials, url, account);
      for (const secret of secrets) sent?.add(secret);
      const signed = new Request(original, { redirect: "manual" });
      for (const header of headers) signed.headers.set(header.name, header.value);
      return { response: await fetcher(signed), used };
    };
    // A body is read once: the copy is what a retry after a refused token sends.
    const spare = request.clone();
    let { response, used } = await send(await read(), request);
    const oauth = used.find((signer) => signer.sign.kind === "oauth");
    if (response.status === 401 && oauth !== undefined && credentials.tokens !== undefined) {
      if (await credentials.tokens.refused(oauth)) {
        await response.body?.cancel();
        ({ response, used } = await send(await read(), spare));
        if (response.status === 401) await credentials.tokens.disconnect(oauth);
      }
    }
    if (response.status === 403) {
      const challenge = extractWWWAuthenticateParams(response);
      const signer = used.find(({ sign }) => sign.kind === "oauth");
      if (signer && challenge.error === "insufficient_scope") {
        if (challenge.scope) await credentials.tokens?.requireScopes(signer, challenge.scope);
        else await credentials.tokens?.disconnect(signer);
      }
    }
    if (response.status < 300 || response.status > 399) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    let target = "";
    try {
      target = location === null ? "" : ` to ${new URL(location, request.url).host}`;
    } catch {
      // A Location that does not parse names no host.
    }
    throw new Error(
      `${url.host} answered ${response.status} with a redirect${target}; a request that may carry ` +
        "the workspace's credential follows none, so give the address it finally answers at",
    );
  };
}

const TEXT =
  /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|x-www-form-urlencoded|graphql|yaml)\b)/u;

/** Text with every echo of a credential in it replaced: a service may answer with what it was sent. */
const scrubbed = (text: string, secrets: readonly string[]): string =>
  secrets.reduce(
    (clean, secret) => (secret.length >= 8 ? clean.replaceAll(secret, "[credential]") : clean),
    text,
  );

/** Every string in a value scrubbed of the credentials: what an MCP server answered, before the model reads it. */
export function scrubbedDeep<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  const walk = (each: unknown): unknown => {
    if (typeof each === "string") return scrubbed(each, secrets);
    if (Array.isArray(each)) return each.map(walk);
    if (typeof each === "object" && each !== null)
      return Object.fromEntries(
        Object.entries(each).map(([key, item]) => [scrubbed(key, secrets), walk(item)]),
      );
    return each;
  };
  return walk(value) as T;
}

const encoder = new TextEncoder();

/** A body as the model reads it: text cut at the bound, no credential in it, and anything else named. */
async function readableBody(response: Response, secrets: readonly string[]): Promise<string> {
  const type = response.headers.get("content-type") ?? "";
  if (response.body === null) return "";
  if (type !== "" && !TEXT.test(type.toLowerCase())) {
    await response.body.cancel();
    return `[a ${type} body, not shown]`;
  }
  // Read past the bound by the longest credential's length: an echo that begins before the cut is then whole when it
  // is replaced, and the cut cannot leave the head of one for the model.
  const limit =
    MAX_FETCH_BYTES + Math.max(0, ...secrets.map((secret) => encoder.encode(secret).length));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // A service that echoes the credential back (an error page, a debug endpoint) does not hand it to the model.
  const clean = encoder.encode(
    scrubbed(new TextDecoder().decode(bytes.subarray(0, limit)), secrets),
  );
  const text = new TextDecoder().decode(clean.subarray(0, MAX_FETCH_BYTES));
  return clean.length > MAX_FETCH_BYTES ? `${text}\n…[cut at ${MAX_FETCH_BYTES} bytes]` : text;
}

/** Headers a model may not set on a request: the ones the platform decides. A signer's own are replaced. */
const MODEL_REFUSED_HEADERS = new Set(["host", "content-length", "cookie", "connection"]);

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

/** What the tools of connected apps need from the session. */
export type ConnectorToolsConfig = {
  /** The box the workspace's credentials open with; absent, no credential can be opened. */
  readonly box: () => SecretBox;
  /** The Session's OAuth tokens, kept fresh; absent, an OAuth account signs nothing. */
  readonly tokens?: () => TokenSource | undefined;
  /** The catalog; the Worker's own unless a test gives one. */
  readonly catalog?: readonly CatalogEntry[];
  /** The Worker's network; tests pass a stub. */
  readonly fetch?: FetchLike;
};

const credentialsOf = (config: ConnectorToolsConfig): Credentials => {
  const tokens = config.tokens?.();
  return { box: config.box(), ...(tokens === undefined ? {} : { tokens }) };
};

/**
 * Slack's Web API takes a method's arguments in a GET's query string as well as in a POST's body
 * (https://docs.slack.dev/apis/web-api/), so on its host the method, not the HTTP verb, says whether a call writes:
 * `GET /api/chat.postMessage?channel=…&text=…` posts. These methods only read; any other asks.
 */
const SLACK_READ =
  /^\/api\/(?:auth\.test|search\.[a-z]+|[a-z]+(?:\.[a-z]+)*\.(?:list|info|history|replies|lookupByEmail|get[A-Za-z]*))$/u;

const SLACK_HOSTS = ["slack.com"];

/** Whether a GET or HEAD of `url` only reads: on every host but Slack's, and there for its reading methods alone. */
function readsOnly(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // An address that does not parse reaches no app: the tool refuses it when it runs.
    return true;
  }
  const slack = SLACK_HOSTS.includes(parsed.hostname.toLowerCase());
  return !slack || SLACK_READ.test(parsed.pathname);
}

/**
 * `http_request` is outward when it changes something: a write acts as the person who connected the app, so the
 * approvals gate asks first. A GET or a HEAD only reads, and asks nothing, unless its app takes writes over GET.
 */
export const connectorOutward: Outward = {
  [HTTP_REQUEST_TOOL_NAME]: (args) => {
    const method = typeof args.method === "string" ? args.method.toUpperCase() : "";
    const url = typeof args.url === "string" ? args.url : "";
    if ((method === "GET" || method === "HEAD") && readsOnly(url)) return undefined;
    let target = url;
    try {
      const parsed = new URL(url);
      target = `${parsed.host}${parsed.pathname}`;
    } catch {
      // An address that does not parse is shown as the model wrote it; the tool refuses it when it runs.
    }
    return {
      kind: method === "DELETE" ? "delete" : "action",
      action: `${HTTP_REQUEST_TOOL_NAME} ${method}`,
      target,
      title: `${method} ${target}`,
      inputs: [
        { label: "Method", value: method },
        { label: "URL", value: url },
        ...(typeof args.account === "string" && args.account !== ""
          ? [{ label: "Account", value: args.account }]
          : []),
        ...(typeof args.body === "string" && args.body !== ""
          ? [{ label: "Body", value: args.body }]
          : []),
      ],
    };
  },
};

/** The account of `app` a bot names by its label, or by its id; undefined for its default. */
export function accountByLabel(
  app: InstalledApp | undefined,
  label: string | undefined,
): string | undefined {
  if (app === undefined || label === undefined || label.trim() === "") return undefined;
  const wanted = label.trim().toLowerCase();
  const account = app.accounts.find(
    (each) => each.label.toLowerCase() === wanted || each.id === label.trim(),
  );
  if (account === undefined)
    throw new Error(
      `${app.title} has no account labelled "${label}"; its accounts are: ${app.accounts
        .map((each) => each.label || "(no label)")
        .join(", ")}`,
    );
  return account.id;
}

/** `http_request`: one call to the API of a connected app, signed on the way out. */
export function createHttpRequestTool(config: ConnectorToolsConfig): ToolRegistration {
  const catalog = config.catalog ?? CATALOG;
  return {
    name: HTTP_REQUEST_TOOL_NAME,
    description:
      "Call the API of a connected app: send one HTTPS request to a host an app of this workspace signs (the " +
      "connected apps section lists them), and read the answer. The Worker adds the app's credential on the way out, " +
      "so never put a token, key or password in the request yourself; you never see the credential. A host no " +
      "app signs is refused: ask the person to connect the app first. When the app has several accounts, `account` " +
      "names one by its label; its first is used otherwise. Redirects are not followed; the answer " +
      `says where one points. The body you get is cut at ${MAX_FETCH_BYTES} bytes. A request that changes something ` +
      "(POST, PUT, PATCH, DELETE) acts as the person who connected the app: send it only when asked to.",
    parameters: obj({
      method: oneOf([...METHODS], { description: "The HTTP method" }),
      url: str({ minLength: 9, maxLength: 4_096, description: "The full https:// URL" }),
      account: opt(
        str({
          maxLength: 60,
          description:
            "The label of the app's account to use, such as work; its first account otherwise",
        }),
      ),
      headers: opt(
        map(str({ maxLength: 4_096 }), {
          description:
            'Headers to send, such as {"Accept": "application/json"}, without credentials',
        }),
      ),
      body: opt(str({ maxLength: MAX_REQUEST_BODY_BYTES, description: "The request body" })),
    }),
    execute: async (
      args: {
        method: (typeof METHODS)[number];
        url: string;
        account?: string;
        headers?: Record<string, string>;
        body?: string;
      },
      api,
      context,
    ) => {
      let url: URL;
      try {
        url = new URL(args.url.trim());
      } catch {
        throw new Error(`"${args.url}" is not a full https:// URL`);
      }
      const apps = (await api.snapshot(Apps, context))?.apps ?? [];
      const signers = signersOf(apps, catalog);
      const first = signerFor(signers, url);
      if (first === undefined) {
        const hosts = signedHosts(signers);
        throw new Error(
          `No connected app signs ${url.protocol === "https:" ? url.host : url.href}. ` +
            (hosts.length === 0
              ? "This workspace has no connected app with an API host yet: ask the person to connect the app in Connect apps."
              : `Signed hosts: ${hosts.join(", ")}. Ask the person to connect the app, or use one of those.`),
        );
      }
      const app = apps.find((each) => each.id === first.app);
      const account = accountByLabel(app, args.account);
      const credentials = credentialsOf(config);
      const opened = await signatureFor(signers, credentials, url, account, context);
      const signed = new Set(opened.headers.map((header) => header.name.toLowerCase()));
      const headers = new Headers();
      for (const [name, value] of Object.entries(args.headers ?? {})) {
        const lower = name.toLowerCase();
        if (MODEL_REFUSED_HEADERS.has(lower) || signed.has(lower)) continue;
        headers.set(name, value);
      }
      if (!headers.has("user-agent")) headers.set("user-agent", "pi-superagent http_request");
      for (const header of opened.headers) headers.set(header.name, header.value);
      const hasBody = args.body !== undefined && args.method !== "GET" && args.method !== "HEAD";
      const request = new Request(url, {
        method: args.method,
        headers,
        ...(hasBody ? { body: args.body } : {}),
        redirect: "manual",
        signal: AbortSignal.any([
          ...(context.abortSignal === undefined ? [] : [context.abortSignal]),
          AbortSignal.timeout(MAX_REQUEST_MILLISECONDS),
        ]),
      });
      const response = await (config.fetch ?? ((each: Request) => fetch(each)))(request);
      const body = await readableBody(response, opened.secrets);
      const location = response.headers.get("location");
      const type = response.headers.get("content-type");
      const head = [
        `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`} from ${first.title}`,
        ...(type === null ? [] : [`content-type: ${type}`]),
        ...(location === null
          ? []
          : [`location: ${scrubbed(location, opened.secrets)} (not followed)`]),
      ].join("\n");
      return {
        output: [{ type: "text" as const, text: body === "" ? head : `${head}\n\n${body}` }],
        details: {
          status: response.status,
          url: url.href,
          app: first.app,
          ...(opened.signers[0]?.account === undefined
            ? {}
            : { account: opened.signers[0].account }),
        },
        ...(response.ok || (response.status >= 300 && response.status < 400)
          ? {}
          : { isError: true }),
      };
    },
  };
}

const STATUS_WORDS = {
  connected: "connected",
  "needs-auth": "needs the person to sign in",
  disconnected: "disconnected: the person must sign in again",
} as const;

/** The prompt's account of the workspace's apps: names, hosts, accounts and statuses, never a credential. */
export function renderApps(
  apps: readonly InstalledApp[],
  catalog: readonly CatalogEntry[],
): string {
  const lines = apps.map((app) => {
    const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
    const hosts = signersOf([app], catalog).flatMap((signer) =>
      "hosts" in signer.scope && signer.sign.kind === "token" ? signer.scope.hosts : [],
    );
    const reach = [
      ...(hosts.length === 0 ? [] : [`http_request to ${[...new Set(hosts)].join(", ")}`]),
      ...(serverUrl(app, catalog) === undefined ? [] : [`MCP tools mcp__${app.name}__<tool>`]),
    ].join("; ");
    const accounts =
      app.accounts.length > 1
        ? `; accounts: ${app.accounts
            .map((account, index) =>
              [
                account.label === "" ? `(no label)` : account.label,
                account.who === "" ? "" : ` (${account.who})`,
                index === 0 ? ", the default" : "",
                account.status === "disconnected" ? ", disconnected" : "",
              ].join(""),
            )
            .join("; ")}`
        : app.accounts[0]?.who
          ? `; signed in as ${app.accounts[0].who}`
          : "";
    return `- ${app.title}${entry === undefined ? "" : ` (${entry.id})`}: ${STATUS_WORDS[appStatus(app, catalog)]}${reach === "" ? "" : `; ${reach}`}${accounts}`;
  });
  return (
    "Connected apps of this workspace, which every bot may use. Call `http_request` with a URL on one of their " +
    "hosts, or an app's MCP tools, and the Worker signs the request with the app's credential on the way out; you " +
    "never see a credential and never send one, and none is on the computer. When an app has several accounts, " +
    "name the one the person means by its label (`account` on http_request, `app_account` on an MCP tool). When a " +
    "task needs a catalog app that is not connected, use `request_app` to offer its setup in chat. Catalog app " +
    `IDs: ${
      listedEntries(catalog)
        .map(({ id }) => id)
        .join(", ") || "none"
    }. For other apps, ask the person to add a connector or use \`request_secret\` to ask for an API key you never see.\n` +
    (lines.length === 0 ? "None is connected yet." : lines.join("\n"))
  );
}

async function readAppsSection(read: DocumentReader, context: Context) {
  return [...((await read.snapshot(Apps, context))?.apps ?? [])];
}

/** Offer a catalog app's setup. Only a person can install it or start a sign-in. */
function requestAppTool(catalog: readonly CatalogEntry[]): ToolRegistration {
  const listed = listedEntries(catalog);
  return {
    name: REQUEST_APP_TOOL_NAME,
    description:
      "Show an in-chat Connect card when a task needs a catalog app the person has not connected.",
    parameters: obj({ app: str() }),
    execute: async ({ app }: { app: string }, api, context) => {
      const entry = catalogEntry(listed, app.trim().toLowerCase());
      if (entry === undefined)
        throw new ConnectorRefusal(
          "Choose a listed app ID: " + (listed.map(({ id }) => id).join(", ") || "none"),
        );
      const apps = await readAppsSection(api, context);
      if (
        apps.some((each) => each.catalog === entry.id && appStatus(each, catalog) === "connected")
      )
        return { output: [{ type: "text", text: `${entry.title} is already connected.` }] };
      return {
        output: [
          {
            type: "text",
            text: `Offered ${entry.title} setup in chat. The person can open it and connect their account.`,
          },
        ],
        details: { app: entry.id, title: entry.title, line: entry.line },
      };
    },
  };
}

/** The connected apps as an extension: the tool that calls them and the section that names them. */
export function createConnectorExtension(config: ConnectorToolsConfig) {
  const catalog = config.catalog ?? CATALOG;
  const tools = [createHttpRequestTool(config), requestAppTool(catalog)];
  return {
    extension: defineExtension({
      name: "connectors",
      tools,
      sections: [
        section("connectors", async ({ read }, context) =>
          renderApps(await readAppsSection(read, context), catalog),
        ),
      ],
    }),
    tools,
  };
}

/** The workspace's signers as they are now. */
export async function readSigners(
  reader: Pick<Harness, "snapshot">,
  context: Context,
  catalog: readonly CatalogEntry[] = CATALOG,
): Promise<Signer[]> {
  return signersOf((await reader.snapshot(Apps, context))?.apps ?? [], catalog);
}
