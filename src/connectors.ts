import type { Context } from "@earendil-works/chord/context";
import { map, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  defineDoc,
  defineExtension,
  type DocumentReader,
  type Harness,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Outward } from "./approvals.ts";
import { isLocalHost, MAX_FETCH_BYTES } from "./fetch.ts";
import { recordId, type SecretBox } from "./secrets.ts";

/**
 * Connected apps: the workspace's credentials for the services its bots work with, available to every bot, as Grok
 * Bot's apps are ("A connected app is available to every Bot you run", and "OAuth tokens are held on Cursor's connector
 * backend, and the Bot invokes tools without receiving them",
 * https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app).
 *
 * A connector is a credential bound to the hosts it signs: the Worker adds it to a request for one of those hosts on
 * the way out ({@link signRequest}), and to nothing else. The credential is sealed at rest ({@link SecretBox}), never
 * written to the computer, and never in a model's context: the model sees a connector's name and hosts, and calls
 * `http_request` (or an MCP server's tools) with plain URLs.
 *
 * GitHub and Slack are presets of the same thing: the hosts and the header their APIs read. Any other API with a key
 * or a bearer token is an `http` connector naming its host and header.
 */

export type ConnectorKind = "github" | "slack" | "http";

/** One connected app, as the workspace's document keeps it. */
export type Connector = {
  readonly id: string;
  readonly kind: ConnectorKind;
  /** What a person and a bot call it: "GitHub", "Linear". */
  readonly label: string;
  /** The host names it signs, exactly: `api.github.com`. A request to any other host never carries it. */
  readonly hosts: string[];
  /** The header the credential goes in: `Authorization`, `X-API-Key`. */
  readonly header: string;
  /** What precedes the credential in that header: `Bearer `, or nothing. */
  readonly prefix: string;
  /** The credential, sealed for this record (`connector:<id>`). */
  readonly secret: string;
  /** Who connected it: a person's name, or `secure form` when a person answered a bot's form. */
  readonly by: string;
  /** Unix milliseconds. */
  readonly at: number;
};

/** A connector as a person, the app and a bot see it: everything but its credential. */
export type ConnectorSummary = Omit<Connector, "secret">;

/** The workspace's connected apps. Session scope: every bot of the workspace shares them. */
export const Connectors = defineDoc<{ connectors: Connector[] }>({
  kind: "app.connectors",
  version: 1,
  scope: "session",
  initial: () => ({ connectors: [] }),
  checkpointWhen: () => false,
});

/** How many apps one workspace connects, so a run cannot fill the document. */
export const MAX_CONNECTORS = 50;
/** The longest credential a connector keeps: a token or a key, not a document. */
export const MAX_CREDENTIAL_CHARACTERS = 4_096;
/** The largest body one `http_request` sends. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** How long one `http_request` may take, body included. */
export const MAX_REQUEST_MILLISECONDS = 30_000;

export const HTTP_REQUEST_TOOL_NAME = "http_request";

type Preset = {
  readonly label: string;
  readonly hosts: string[];
  readonly header: string;
  readonly prefix: string;
};

/** The apps that need only a token: the hosts their APIs answer on and how they read it. */
export const CONNECTOR_PRESETS: Readonly<Record<Exclude<ConnectorKind, "http">, Preset>> = {
  // https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api
  github: {
    label: "GitHub",
    hosts: ["api.github.com", "uploads.github.com"],
    header: "Authorization",
    prefix: "Bearer ",
  },
  // https://api.slack.com/web#authentication
  slack: { label: "Slack", hosts: ["slack.com"], header: "Authorization", prefix: "Bearer " },
};

/** Why a connector could not be added, in words a person or the model reads. */
export class ConnectorRefusal extends Error {}

const HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u;
/** Headers a connector may not take: the ones that would change where or how the request goes, not who sends it. */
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

/** What a person asks for when they connect an app. */
export type ConnectorInput = {
  readonly kind: ConnectorKind;
  readonly credential: string;
  /** An `http` connector's name; a preset's own when absent. */
  readonly label?: string;
  /** An `http` connector's host; a preset's own hosts otherwise. */
  readonly host?: string;
  readonly header?: string;
  readonly prefix?: string;
};

/** The connector `input` describes, its credential not yet sealed: refused in plain words when it is not one. */
export function connectorShape(input: ConnectorInput): Preset & { readonly kind: ConnectorKind } {
  const credential = input.credential.trim();
  if (credential === "") throw new ConnectorRefusal("A connector needs its token or key");
  if (credential.length > MAX_CREDENTIAL_CHARACTERS)
    throw new ConnectorRefusal(`A token is ${MAX_CREDENTIAL_CHARACTERS} characters at most`);
  if (/[\r\n]/u.test(credential))
    throw new ConnectorRefusal("A token is one line: it goes in a header");
  if (input.kind !== "http") {
    const preset = CONNECTOR_PRESETS[input.kind];
    return { kind: input.kind, ...preset, label: input.label?.trim() || preset.label };
  }
  const label = input.label?.trim() ?? "";
  if (label === "" || label.length > 60)
    throw new ConnectorRefusal("Name the app in a few words, such as Linear");
  if (input.host === undefined) throw new ConnectorRefusal("Name the host the token is for");
  const header = input.header?.trim() || "Authorization";
  if (!HEADER.test(header) || RESERVED_HEADERS.has(header.toLowerCase()))
    throw new ConnectorRefusal(`"${header}" is not a header a credential can go in`);
  const prefix = input.prefix ?? (header.toLowerCase() === "authorization" ? "Bearer " : "");
  if (prefix.length > 40 || /[\r\n]/u.test(prefix))
    throw new ConnectorRefusal("The prefix is a short word such as Bearer");
  return { kind: "http", label, hosts: [connectorHost(input.host)], header, prefix };
}

const summaryOf = ({ secret: _secret, ...summary }: Connector): ConnectorSummary => summary;

/** What reads the workspace's connectors: a Harness, or a tool's own API. */
export type ConnectorReader = Pick<Harness, "snapshot">;

/** Every connector of the workspace, oldest first, without credentials. */
export async function listConnectors(
  reader: ConnectorReader,
  context: Context,
): Promise<ConnectorSummary[]> {
  return ((await reader.snapshot(Connectors, context))?.connectors ?? []).map(summaryOf);
}

/**
 * Connects an app: the credential is sealed before the commit, so the document never holds it in the clear. A host
 * another connector already signs is refused, so one request is never signed by two apps.
 */
export async function addConnector(
  harness: Pick<Harness, "commit">,
  box: SecretBox,
  input: ConnectorInput & { readonly by: string },
  context: Context,
): Promise<ConnectorSummary> {
  const shape = connectorShape(input);
  const id = recordId("con");
  const secret = await box.seal(`connector:${id}`, input.credential.trim());
  const connector: Connector = { id, ...shape, secret, by: input.by, at: Date.now() };
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Connectors);
    if (doc.connectors.length >= MAX_CONNECTORS)
      throw new ConnectorRefusal(
        `This workspace already connects ${MAX_CONNECTORS} apps; remove one first`,
      );
    for (const other of doc.connectors) {
      const shared = other.hosts.find((host) => connector.hosts.includes(host));
      if (shared !== undefined)
        throw new ConnectorRefusal(
          `${other.label} already signs requests to ${shared}; remove it before connecting another credential for that host`,
        );
    }
    doc.connectors.push(connector);
  }, context);
  return summaryOf(connector);
}

/** Removes a connector, and its credential with it. True when one was removed. */
export async function removeConnector(
  harness: Pick<Harness, "commit">,
  id: string,
  context: Context,
): Promise<boolean> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(Connectors);
    const index = doc.connectors.findIndex((connector) => connector.id === id);
    if (index === -1) return false;
    doc.connectors.splice(index, 1);
    return true;
  }, context);
}

/** The connector that signs `url`: an https URL whose host one of them names exactly. */
export function connectorFor(connectors: readonly Connector[], url: URL): Connector | undefined {
  if (url.protocol !== "https:" || url.port !== "") return undefined;
  const host = url.hostname.toLowerCase();
  return connectors.find((connector) => connector.hosts.includes(host));
}

/** The header a connector adds, with its credential opened. Host code only: never returned to a model. */
export async function credentialHeader(
  box: SecretBox,
  connector: Connector,
): Promise<{ readonly name: string; readonly value: string; readonly credential: string }> {
  const credential = await box.open(`connector:${connector.id}`, connector.secret);
  return { name: connector.header, value: `${connector.prefix}${credential}`, credential };
}

/** Where git's smart HTTP transport goes on GitHub: `/<owner>/<repo>[.git]/info/refs`, `/git-upload-pack`, `/git-receive-pack`. */
const GITHUB_GIT_PATH = /^\/[^/]+\/[^/]+\/(?:info\/refs|git-upload-pack|git-receive-pack)$/u;

/**
 * The GitHub connector whose token signs `url` as git's transport: a clone, fetch or push over https on github.com.
 * Git sends the token as a password (`x-access-token`), not as the REST API's bearer token.
 */
function gitConnectorFor(connectors: readonly Connector[], url: URL): Connector | undefined {
  if (url.protocol !== "https:" || url.port !== "" || url.hostname.toLowerCase() !== "github.com")
    return undefined;
  if (!GITHUB_GIT_PATH.test(url.pathname)) return undefined;
  return connectors.find((connector) => connector.kind === "github");
}

/** A header that signs a request on its way out. Host code only: never returned to a model or the computer. */
export type Signature = { readonly name: string; readonly value: string };

/**
 * How `url` is signed as it leaves the workspace: the header of the connector of its host, or, for git's transport on
 * github.com, the GitHub connector's token as git sends it. `undefined` when no connector signs it.
 */
export async function signatureFor(
  connectors: readonly Connector[],
  box: SecretBox,
  url: URL,
): Promise<Signature | undefined> {
  const connector = connectorFor(connectors, url);
  if (connector !== undefined) {
    const { name, value } = await credentialHeader(box, connector);
    return { name, value };
  }
  const git = gitConnectorFor(connectors, url);
  if (git === undefined) return undefined;
  const { credential } = await credentialHeader(box, git);
  return { name: "Authorization", value: `Basic ${btoa(`x-access-token:${credential}`)}` };
}

/** The hosts a request may be signed for: every connector's, and github.com for git when GitHub is connected. */
export function signedHosts(connectors: readonly Connector[]): string[] {
  const hosts = new Set(connectors.flatMap((connector) => connector.hosts));
  if (connectors.some((connector) => connector.kind === "github")) hosts.add("github.com");
  return [...hosts];
}

/**
 * The request as it leaves the workspace: signed by the connector of its host, when there is one, and unchanged
 * otherwise. This is the one place a credential meets a request ({@link signatureFor}): the Worker's own requests
 * (`http_request`, an MCP server's) take it here, and the computer's through the Session's `signEgress`, which the
 * sandbox Worker's egress asks for each request of a workspace's sandboxes (src/sandbox/egress.ts).
 */
export async function signRequest(
  request: Request,
  connectors: readonly Connector[],
  box: SecretBox,
): Promise<Request> {
  const signature = await signatureFor(connectors, box, new URL(request.url));
  if (signature === undefined) return request;
  const signed = new Request(request);
  signed.headers.set(signature.name, signature.value);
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

export async function egressAnswer(
  connectors: readonly Connector[],
  box: SecretBox,
  url: string,
  method: string,
): Promise<EgressAnswer> {
  const parsed = new URL(url);
  const signature = egressSigns(method, parsed)
    ? await signatureFor(connectors, box, parsed)
    : undefined;
  return { hosts: signedHosts(connectors), ...(signature === undefined ? {} : { signature }) };
}

/** What the Worker's own requests go through. Tests pass a stub, so nothing in them reaches the internet. */
export type FetchLike = (request: Request) => Promise<Response>;

/**
 * A fetch that signs each request with the workspace's connectors as they are now: a connector removed a moment ago
 * signs nothing more. It follows no redirect: a credential in a custom header (an MCP server's `X-API-Key`) would
 * follow one to any host, since only `Authorization` is dropped on a cross-origin redirect. A redirect fails the call,
 * naming where it pointed, so a person gives the server's final address instead.
 */
export function signingFetch(
  read: () => Promise<readonly Connector[]>,
  box: SecretBox,
  fetcher: FetchLike = (request) => fetch(request),
): FetchLike {
  return async (request) => {
    const signed = await signRequest(request, await read(), box);
    const response = await fetcher(new Request(signed, { redirect: "manual" }));
    if (response.status < 300 || response.status > 399) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    let target = "";
    try {
      target = location === null ? "" : ` to ${new URL(location, signed.url).host}`;
    } catch {
      // A Location that does not parse names no host.
    }
    throw new Error(
      `${new URL(signed.url).host} answered ${response.status} with a redirect${target}; a request that may carry ` +
        "the workspace's credential follows none, so give the address it finally answers at",
    );
  };
}

const TEXT =
  /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|x-www-form-urlencoded|graphql|yaml)\b)/u;

/** Text with every echo of the credential in it replaced: a service may answer with what it was sent. */
const scrubbed = (text: string, credential: string | undefined): string =>
  credential !== undefined && credential.length >= 8
    ? text.replaceAll(credential, "[credential]")
    : text;

const encoder = new TextEncoder();

/** A body as the model reads it: text cut at the bound, the credential never in it, and anything else named. */
async function readableBody(response: Response, credential: string | undefined): Promise<string> {
  const type = response.headers.get("content-type") ?? "";
  if (response.body === null) return "";
  if (type !== "" && !TEXT.test(type.toLowerCase())) {
    await response.body.cancel();
    return `[a ${type} body, not shown]`;
  }
  // Read past the bound by the credential's length: an echo that begins before the cut is then whole when it is
  // replaced, and the cut cannot leave the head of one for the model.
  const limit =
    MAX_FETCH_BYTES + (credential === undefined ? 0 : encoder.encode(credential).length);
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
    scrubbed(new TextDecoder().decode(bytes.subarray(0, limit)), credential),
  );
  const text = new TextDecoder().decode(clean.subarray(0, MAX_FETCH_BYTES));
  return clean.length > MAX_FETCH_BYTES ? `${text}\n…[cut at ${MAX_FETCH_BYTES} bytes]` : text;
}

/** Headers a model may not set on a request: the connector's own, and the ones the platform decides. */
const MODEL_REFUSED_HEADERS = new Set(["host", "content-length", "cookie", "connection"]);

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

/** What the tools of connected apps need from the session. */
export type ConnectorToolsConfig = {
  /** The box the workspace's credentials open with; absent, no credential can be opened. */
  readonly box: () => SecretBox;
  /** The Worker's network; tests pass a stub. */
  readonly fetch?: FetchLike;
};

/**
 * Slack's Web API takes a method's arguments in a GET's query string as well as in a POST's body
 * (https://docs.slack.dev/apis/web-api/), so on its host the method, not the HTTP verb, says whether a call writes:
 * `GET /api/chat.postMessage?channel=…&text=…` posts. These methods only read; any other asks.
 */
const SLACK_READ =
  /^\/api\/(?:auth\.test|search\.[a-z]+|[a-z]+(?:\.[a-z]+)*\.(?:list|info|history|replies|lookupByEmail|get[A-Za-z]*))$/u;

/** Whether a GET or HEAD of `url` only reads: on every host but Slack's, and there for its reading methods alone. */
function readsOnly(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // An address that does not parse reaches no app: the tool refuses it when it runs.
    return true;
  }
  const slack = CONNECTOR_PRESETS.slack.hosts.includes(parsed.hostname.toLowerCase());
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
        ...(typeof args.body === "string" && args.body !== ""
          ? [{ label: "Body", value: args.body }]
          : []),
      ],
    };
  },
};

/** `http_request`: one call to the API of a connected app, signed on the way out. */
export function createHttpRequestTool(config: ConnectorToolsConfig): ToolRegistration {
  return {
    name: HTTP_REQUEST_TOOL_NAME,
    description:
      "Call the API of a connected app: send one HTTPS request to a host a connector of this workspace signs (the " +
      "connected apps section lists them), and read the answer. The Worker adds the app's credential on the way out, " +
      "so never put a token, key or password in the request yourself; you never see the credential. A host no " +
      "connector signs is refused: ask the person to connect the app first. Redirects are not followed; the answer " +
      `says where one points. The body you get is cut at ${MAX_FETCH_BYTES} bytes. A request that changes something ` +
      "(POST, PUT, PATCH, DELETE) acts as the person who connected the app: send it only when asked to.",
    parameters: obj({
      method: oneOf([...METHODS], { description: "The HTTP method" }),
      url: str({ minLength: 9, maxLength: 4_096, description: "The full https:// URL" }),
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
      const connectors = (await api.snapshot(Connectors, context))?.connectors ?? [];
      const connector = connectorFor(connectors, url);
      if (connector === undefined) {
        const hosts = connectors.flatMap((each) => each.hosts);
        throw new Error(
          `No connected app signs ${url.protocol === "https:" ? url.host : url.href}. ` +
            (hosts.length === 0
              ? "This workspace has no connected apps yet: ask the person to connect the app in Settings."
              : `Connected hosts: ${hosts.join(", ")}. Ask the person to connect the app, or use one of those.`),
        );
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(args.headers ?? {})) {
        const lower = name.toLowerCase();
        if (MODEL_REFUSED_HEADERS.has(lower) || lower === connector.header.toLowerCase()) continue;
        headers.set(name, value);
      }
      if (!headers.has("user-agent")) headers.set("user-agent", "pi-superagent http_request");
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
      const header = await credentialHeader(config.box(), connector);
      request.headers.set(header.name, header.value);
      const response = await (config.fetch ?? ((each: Request) => fetch(each)))(request);
      const body = await readableBody(response, header.credential);
      const location = response.headers.get("location");
      const type = response.headers.get("content-type");
      const head = [
        `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`} from ${connector.label}`,
        ...(type === null ? [] : [`content-type: ${type}`]),
        ...(location === null
          ? []
          : [`location: ${scrubbed(location, header.credential)} (not followed)`]),
      ].join("\n");
      return {
        output: [{ type: "text" as const, text: body === "" ? head : `${head}\n\n${body}` }],
        details: {
          status: response.status,
          url: url.href,
          connector: connector.id,
        },
        ...(response.ok || (response.status >= 300 && response.status < 400)
          ? {}
          : { isError: true }),
      };
    },
  };
}

/** The prompt's account of the connected apps: names and hosts, never a credential. */
export function renderConnectors(connectors: readonly ConnectorSummary[]): string {
  const lines = connectors.map(
    (connector) => `- ${connector.label}: ${connector.hosts.join(", ")}`,
  );
  return (
    "Connected apps of this workspace, which every bot may use. Call `http_request` with a URL on one of their " +
    "hosts and the Worker signs it with the app's credential on the way out; you never see a credential and never " +
    "send one, and none is on the computer. When a task needs an app that is not connected, ask the person to " +
    "connect it in Settings, or ask for its API key with `request_secret`, which never shows you the key.\n" +
    (lines.length === 0 ? "None is connected yet." : lines.join("\n"))
  );
}

async function readConnectors(read: DocumentReader, context: Context) {
  return ((await read.snapshot(Connectors, context))?.connectors ?? []).map(summaryOf);
}

/** The connected apps as an extension: the tool that calls them and the section that names them. */
export function createConnectorExtension(config: ConnectorToolsConfig) {
  const tools = [createHttpRequestTool(config)];
  return {
    extension: defineExtension({
      name: "connectors",
      tools,
      sections: [
        section("connectors", async ({ read }, context) =>
          renderConnectors(await readConnectors(read, context)),
        ),
      ],
    }),
    tools,
  };
}
