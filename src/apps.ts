import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { type CatalogEntry, catalogEntry } from "./catalog.ts";

/**
 * The workspace's apps (docs/adr/0002-connectors.md): an app is a catalog entry or a custom connector, and an account
 * is one sign-in to it. Grok Bot's words: an app is **Added** once installed, whatever its sign-in; it is **Connected**
 * when one of its accounts works, or when it needs no sign-in and its tools were listed; **Needs auth** when it needs a
 * sign-in and none has finished; **Disconnected** when every account it had was refused
 * (https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app). The status is derived, never stored twice: only an
 * account's own status (whether the provider refused its token) is kept.
 *
 * Every credential is sealed for the record it belongs to (src/secrets.ts): an account's for `account:<id>`, a custom
 * connector's headers for `app:<id>:headers` and its OAuth client secret for `app:<id>:client`. An account migrated
 * from a connector keeps its record's id and its ciphertext, sealed for `connector:<id>`, until it is next written.
 */

/** Where a signer's credential goes: the hosts it names exactly, or the URLs under one prefix. */
type SignerScope = { readonly hosts: readonly string[] } | { readonly prefix: string };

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

/**
 * How a server was added. `http`: by its URL, Streamable HTTP. `command`: a stdio server the Session started on the
 * workspace's computer behind a bridge (src/mcp-bridge.mjs) that serves Streamable HTTP on one of the computer's ports,
 * so it is reached the same way, at `http://localhost:<port>/mcp`. A stdio session is one stream for the process's
 * life, which the Session, holding no invocation across its evictions, cannot keep; the bridge keeps it on the
 * computer, where Nimbus starts the bridge again when it fails and after a reset.
 *
 * `http://localhost:<port>/…` is the workspace's computer: the Session reaches that port over the computer's binding
 * (the sandbox server port), never over the internet, so a server a bot started there is added by its URL too.
 */
type McpTransportKind = "http" | "command";

/** One tool a server offers, as it answered `tools/list`. */
export type McpTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
};

/** The MCP server of an app (src/apps.ts), as the registry builds its tools from it. */
export type McpServer = {
  /** The app's id. */
  readonly id: string;
  /** The short name in its tools' names: `mcp__<name>__<tool>`. */
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly url: string;
  /** A `command` server's command line, which the bridge runs on the computer. */
  readonly command?: string;
  /** The app's accounts: with more than one, each tool takes `app_account`, one of their labels. */
  readonly accounts?: readonly McpAccount[];
  /** The server's own words on how to use it (`instructions` of its initialize answer), cut. */
  readonly instructions: string;
  readonly tools: McpTool[];
  readonly by: string;
  /** When it was added, and when its tools were last listed; Unix milliseconds. */
  readonly at: number;
  readonly listedAt: number;
};

/** One account of an app, as its tools name it. */
type McpAccount = {
  readonly id: string;
  readonly label: string;
  readonly status: "connected" | "disconnected";
};

export type AccountStatus = "connected" | "disconnected";

/** One sign-in to an app. */
export type AppAccount = {
  /** `acc_…`, or the `con_…` of the connector it was migrated from. */
  readonly id: string;
  /** The person's name for it, "work" or "personal"; "" for none. */
  readonly label: string;
  /** Whose account it is, as the provider names them: an email, a login, a workspace; "" when it said nothing. */
  readonly who: string;
  /** A pasted token, or an OAuth token set (src/oauth.ts). */
  readonly auth: "token" | "oauth";
  /** Whether the provider refused its token for good: then it signs in again with **Reconnect**. */
  readonly status: AccountStatus;
  /** The credential, sealed for `account:<id>`, or for `connector:<id>` while `legacy`. */
  readonly secret: string;
  /** A credential still sealed under the connector record it was migrated from. */
  readonly legacy?: true;
  /** When an OAuth access token expires, Unix milliseconds; absent when it does not say. */
  readonly expiresAt?: number;
  /** Additional scopes the resource asked for, forwarded when the person reconnects. */
  readonly requiredScope?: string;
  readonly by: string;
  readonly at: number;
};

/**
 * A connector the person defined, as Grok Bot's **Add a custom connector** has it: **Remote HTTPS** (a server URL,
 * optional HTTP headers, an optional OAuth client), **Command** (a command line run on the workspace's computer), or
 * **API**, the one type Grok Bot lacks: a host, a header and a key, which a Secure Form for an API key makes.
 */
export type CustomConnector =
  | {
      readonly type: "remote";
      readonly url: string;
      /** The names of the HTTP headers it was given; their values are sealed in `headers`. */
      readonly headerNames: string[];
      /** `[[name, value], …]` as JSON, sealed for `app:<id>:headers`. */
      readonly headers?: string;
      /** Whether the server asked for a sign-in (a 401) when it was added: then it signs in with OAuth. */
      readonly oauth: boolean;
      /**
       * Whether it signs in with a pasted bearer token (a server added with one, as the old Settings sheet did): it
       * needs one, so with none left it is Needs auth and offers no tools until a token is saved again.
       */
      readonly token?: true;
      /** The person's own OAuth client, when they gave one (**Client ID**, **Client Secret**). */
      readonly clientId?: string;
      /** Sealed for `app:<id>:client`. */
      readonly clientSecret?: string;
    }
  | {
      readonly type: "command";
      /** The whole command line the bridge runs on the computer (src/mcp-bridge.mjs). */
      readonly command: string;
      /** Where the bridge answers on the computer: `http://localhost:<port>/mcp`. */
      readonly url: string;
    }
  | {
      readonly type: "api";
      readonly host: string;
      readonly header: string;
      readonly prefix: string;
    };

/** An app the workspace added. */
export type InstalledApp = {
  /** `app_…`, or the `mcp_…` of the server it was migrated from. */
  readonly id: string;
  /** The short name in its tools' names, `mcp__<name>__<tool>`: a catalog entry's id or the custom connector's. */
  readonly name: string;
  /** As a person reads it: "Linear". */
  readonly title: string;
  /** The catalog entry it is, or absent for a custom connector. */
  readonly catalog?: string;
  readonly custom?: CustomConnector;
  readonly accounts: AppAccount[];
  /** Its MCP server's tools, as last listed. */
  readonly tools: McpTool[];
  /** Its MCP server's own words on how to use it. */
  readonly instructions: string;
  /** When its tools were last listed; 0 before they ever were. */
  readonly listedAt: number;
  /** The tools the person turned off on its page: no bot is offered them. */
  readonly off: string[];
  readonly by: string;
  readonly at: number;
};

/** The workspace's apps. Session scope: every bot shares them. */
export const Apps = defineDoc<{ apps: InstalledApp[] }>({
  kind: "app.apps",
  version: 1,
  scope: "session",
  initial: () => ({ apps: [] }),
  checkpointWhen: () => false,
});

export const MAX_APPS = 50;
export const MAX_ACCOUNTS_PER_APP = 10;

/** Why an app change was refused, in words a person or the model reads. */
export class AppRefusal extends Error {}

export type AppStatus = "connected" | "needs-auth" | "disconnected";

/** How an app signs in: an OAuth sign-in, a pasted token, or nothing at all. */
export type SignIn = "oauth" | "token" | "none";

/** How `app` signs in. */
export function signInOf(app: InstalledApp, catalog: readonly CatalogEntry[]): SignIn {
  const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
  if (entry !== undefined) return entry.connect.kind === "mcp" ? "oauth" : "token";
  const custom = app.custom;
  if (custom?.type === "api") return "token";
  if (custom?.type === "remote") {
    if (custom.oauth) return "oauth";
    return custom.token === true ? "token" : "none";
  }
  return "none";
}

/** The status a person reads: derived from its accounts and whether it needs a sign-in. */
export function appStatus(app: InstalledApp, catalog: readonly CatalogEntry[]): AppStatus {
  if (app.accounts.some((account) => account.status === "connected")) return "connected";
  if (app.accounts.length > 0) return "disconnected";
  return signInOf(app, catalog) === "none" && app.listedAt > 0 ? "connected" : "needs-auth";
}

/** An app's MCP server: its URL, when it has one. */
export function serverUrl(app: InstalledApp, catalog: readonly CatalogEntry[]): string | undefined {
  const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
  if (entry !== undefined) return entry.connect.kind === "mcp" ? entry.connect.url : undefined;
  const custom = app.custom;
  return custom?.type === "remote" || custom?.type === "command" ? custom.url : undefined;
}

/** The aad an account's credential is sealed for. */
export const accountAad = (account: Pick<AppAccount, "id" | "legacy">): string =>
  account.legacy === true ? `connector:${account.id}` : `account:${account.id}`;

/** The default account of an app: the first that works, else the first. */
export const defaultAccount = (app: InstalledApp): AppAccount | undefined =>
  app.accounts.find((account) => account.status === "connected") ?? app.accounts[0];

/**
 * Everything that signs a request leaving the workspace, one signer per account, and one for a custom connector's
 * HTTP headers: a pasted token signs its hosts, an OAuth token and a server's headers sign the server's URL only.
 */
export function signersOf(
  apps: readonly InstalledApp[],
  catalog: readonly CatalogEntry[],
): Signer[] {
  const signers: Signer[] = [];
  for (const app of apps) {
    const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
    const url = serverUrl(app, catalog);
    const custom = app.custom;
    if (custom?.type === "remote" && custom.headers !== undefined)
      signers.push({
        app: app.id,
        title: app.title,
        catalog: app.catalog,
        scope: { prefix: custom.url },
        sign: { kind: "headers", secret: custom.headers, aad: `app:${app.id}:headers` },
      });
    // The default account first: the first that works, else the first (`defaultAccount`).
    const ordered = [
      ...app.accounts.filter((account) => account.status === "connected"),
      ...app.accounts.filter((account) => account.status !== "connected"),
    ];
    for (const account of ordered) {
      const base = { app: app.id, account: account.id, title: app.title, catalog: app.catalog };
      if (account.auth === "oauth") {
        if (url === undefined) continue;
        signers.push({
          ...base,
          scope: { prefix: url },
          sign: {
            kind: "oauth",
            secret: account.secret,
            aad: accountAad(account),
            ...(account.expiresAt === undefined ? {} : { expiresAt: account.expiresAt }),
          },
        });
        continue;
      }
      // A pasted token signs the hosts its catalog entry or custom connector names; a migrated MCP server's token
      // signs its server's whole host, as the connector it was did.
      const shape =
        entry?.connect.kind === "token"
          ? entry.connect
          : custom?.type === "api"
            ? { hosts: [custom.host], header: custom.header, prefix: custom.prefix }
            : custom?.type === "remote"
              ? {
                  hosts: [new URL(custom.url).hostname],
                  header: "Authorization",
                  prefix: "Bearer ",
                }
              : undefined;
      if (shape === undefined) continue;
      signers.push({
        ...base,
        scope: { hosts: [...shape.hosts] },
        sign: {
          kind: "token",
          header: shape.header,
          prefix: shape.prefix,
          secret: account.secret,
          aad: accountAad(account),
        },
      });
    }
  }
  return signers;
}

/**
 * The MCP servers whose tools the bots are offered: every app with a server that has listed its tools and either needs
 * no sign-in or has an account, signed in or refused (a refused one tells the bot to have the person sign in again).
 * The tools the person turned off are left out.
 */
export function serversOf(
  apps: readonly InstalledApp[],
  catalog: readonly CatalogEntry[],
): McpServer[] {
  return apps.flatMap((app) => {
    const url = serverUrl(app, catalog);
    if (url === undefined || app.listedAt === 0) return [];
    // An app that signs in offers nothing until an account has: its tools would only be refused.
    if (signInOf(app, catalog) !== "none" && app.accounts.length === 0) return [];
    const off = new Set(app.off);
    return [
      {
        id: app.id,
        name: app.name,
        transport: app.custom?.type === "command" ? ("command" as const) : ("http" as const),
        url,
        ...(app.custom?.type === "command" ? { command: app.custom.command } : {}),
        instructions: app.instructions,
        tools: app.tools.filter((tool) => !off.has(tool.name)),
        accounts: app.accounts.map(({ id, label, status }) => ({ id, label, status })),
        by: app.by,
        at: app.at,
        listedAt: app.listedAt,
      },
    ];
  });
}

/**
 * A plain copy of a value a commit hands out: its drafts are gone once the commit returns, and a draft is a proxy
 * that `structuredClone` refuses.
 */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export async function readApps(
  reader: Pick<Harness, "snapshot">,
  context: Context,
): Promise<InstalledApp[]> {
  return [...((await reader.snapshot(Apps, context))?.apps ?? [])];
}

// ---------------------------------------------------------------------------------------------------------------------
// Migration of today's connectors and MCP servers.

/** A connector as `app.connectors` v1 kept it. */
type LegacyConnector = {
  readonly id: string;
  readonly kind: "github" | "slack" | "http";
  readonly label: string;
  readonly hosts: string[];
  readonly header: string;
  readonly prefix: string;
  readonly secret: string;
  readonly by: string;
  readonly at: number;
};

/** A server as `app.mcp-servers` v1 kept it. */
type LegacyServer = {
  readonly id: string;
  readonly name: string;
  readonly transport: "http" | "command";
  readonly url: string;
  readonly command?: string;
  readonly connectorId?: string;
  readonly instructions: string;
  readonly tools: McpTool[];
  readonly by: string;
  readonly at: number;
  readonly listedAt: number;
};

/** The documents the apps replace, read once to move them and then retired. */
export const LegacyConnectors = defineDoc<{ connectors: LegacyConnector[] }>({
  kind: "app.connectors",
  version: 1,
  scope: "session",
  initial: () => ({ connectors: [] }),
  checkpointWhen: () => false,
});

export const LegacyMcpServers = defineDoc<{ servers: LegacyServer[] }>({
  kind: "app.mcp-servers",
  version: 1,
  scope: "session",
  initial: () => ({ servers: [] }),
  checkpointWhen: () => false,
});

/** The short name of a custom connector made from a connector's label: "Linear API" → `linear-api`. */
export function shortName(title: string, taken: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .replace(/^[^a-z]+/u, "")
      .slice(0, 16)
      .replace(/-+$/u, "") || "app";
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

/** The apps today's connectors and servers become (ADR 0002, "Migration of today's connectors"). */
export function migratedApps(
  connectors: readonly LegacyConnector[],
  servers: readonly LegacyServer[],
): InstalledApp[] {
  const account = (connector: LegacyConnector): AppAccount => ({
    id: connector.id,
    label: "",
    who: "",
    auth: "token",
    status: "connected",
    secret: connector.secret,
    legacy: true,
    by: connector.by,
    at: connector.at,
  });
  const apps: InstalledApp[] = [];
  const taken = new Set<string>();
  const serverTokens = new Set(servers.flatMap((server) => server.connectorId ?? []));
  for (const server of servers) {
    taken.add(server.name);
    const token = connectors.find((connector) => connector.id === server.connectorId);
    apps.push({
      id: server.id,
      name: server.name,
      title: server.name,
      custom:
        server.transport === "command"
          ? { type: "command", command: server.command ?? "", url: server.url }
          : {
              type: "remote",
              url: server.url,
              headerNames: [],
              oauth: false,
              ...(token === undefined ? {} : { token: true as const }),
            },
      accounts: token === undefined ? [] : [account(token)],
      tools: server.tools,
      instructions: server.instructions,
      listedAt: server.listedAt,
      off: [],
      by: server.by,
      at: server.at,
    });
  }
  for (const connector of connectors) {
    if (serverTokens.has(connector.id)) continue;
    const base = {
      id: `app_${connector.id.replace(/^con_/u, "")}`,
      accounts: [account(connector)],
      tools: [],
      instructions: "",
      listedAt: 0,
      off: [],
      by: connector.by,
      at: connector.at,
    };
    if (connector.kind !== "http") {
      taken.add(connector.kind);
      apps.push({ ...base, name: connector.kind, title: connector.label, catalog: connector.kind });
      continue;
    }
    const name = shortName(connector.label, taken);
    taken.add(name);
    apps.push({
      ...base,
      name,
      title: connector.label,
      custom: {
        type: "api",
        host: connector.hosts[0] ?? "",
        header: connector.header,
        prefix: connector.prefix,
      },
    });
  }
  return apps;
}

/**
 * Moves today's connectors and MCP servers into the apps, in one commit at the workspace's start: the commit that first
 * writes the apps document. A `defineDoc` migration changes one document's shape; this one makes one document of two,
 * so it is a commit of its own. Each account keeps its connector's id and ciphertext, so every sealed value still opens.
 *
 * The two documents stay as they were, for a rollback: the release before this one reads them and finds the
 * workspace's connectors and servers where it left them. What a person changes after the move lives in the apps
 * document alone, so a rollback shows the apps as they were at the move. A later release retires the two documents.
 * Once the apps document exists, this does nothing.
 */
export async function migrateApps(
  harness: Pick<Harness, "commit" | "snapshot">,
  context: Context,
): Promise<number> {
  const [connectors, servers] = await Promise.all([
    harness.snapshot(LegacyConnectors, context),
    harness.snapshot(LegacyMcpServers, context),
  ]);
  if (connectors === undefined && servers === undefined) return 0;
  if ((await harness.snapshot(Apps, context)) !== undefined) return 0;
  // Nothing in this release writes the two documents, so what the snapshot read is what moves.
  const moved = migratedApps(connectors?.connectors ?? [], servers?.servers ?? []);
  return harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    for (const app of moved) doc.apps.push(structuredClone(app));
    return moved.length;
  }, context);
}
