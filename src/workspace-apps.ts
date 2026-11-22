import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  addConnector,
  addCustomConnector,
  type AppsDeps,
  type ConnectorInput,
  type CustomInput,
  installApp,
  relistApp,
  removeAccount,
  removeApp,
  removeConnector,
  saveTokenAccount,
  setToolsOff,
} from "./app-actions.ts";
import {
  type AppAccount,
  AppRefusal,
  type AppStatus,
  appStatus,
  type InstalledApp,
  readApps,
  serversOf,
  serverUrl,
  type SignIn,
  signInOf,
  signersOf,
} from "./apps.ts";
import { CATALOG, type CatalogEntry, catalogEntry, listedEntries } from "./catalog.ts";
import { ConnectorRefusal, type FetchLike } from "./connectors.ts";
import { cardSignIn, ConnectCards, failCard, wakeCards } from "./connect-cards.ts";
import {
  enableTools,
  type McpComputer,
  McpRefusal,
  type McpPort,
  type McpRegistry,
} from "./mcp.ts";
import {
  type Callback,
  type CallbackOutcome,
  finishSignIn,
  type OAuthHost,
  SignInRefusal,
  startSignIn,
  type WorkspaceSelector,
} from "./oauth.ts";
import { type SecretBox, SecretsUnavailable, SecretUnreadable } from "./secrets.ts";
import { removeSlack, setSlack, SlackRefusal, type SlackView, slackView } from "./slack.ts";
import {
  answerForm,
  formSummary,
  type FormAnswer,
  removeLogin,
  saveLogin,
  type SecureForm,
  vaultView,
  type VaultLoginSummary,
  VaultRefusal,
} from "./vault.ts";

/**
 * The workspace's apps as a person manages them in **Connect apps** (docs/adr/0002-connectors.md): the catalog, the
 * apps added, their accounts and sign-ins, custom connectors, and the vault's logins and the Secure Forms a bot waits
 * on. The Session holds them; this module is what its one RPC method runs, and the HTTP route a person's app calls.
 * Credentials come in over HTTPS from the app and go out of here only sealed.
 */

/** One account of an app, as **Connect apps** shows it. */
export type AccountView = Pick<
  AppAccount,
  "id" | "label" | "who" | "status" | "auth" | "by" | "at"
>;

/** An app the workspace added, as **Connect apps** shows it. Never a credential. */
export type AppView = {
  readonly id: string;
  /** The short name in its tools' names. */
  readonly name: string;
  readonly title: string;
  /** Its catalog entry, absent for a custom connector. */
  readonly catalog?: string;
  /** `catalog`, or the custom connector's type. */
  readonly type: "catalog" | "remote" | "command" | "api";
  readonly line: string;
  readonly site: string;
  readonly status: AppStatus;
  /** How it signs in: **Authenticate** with the provider, a pasted token, or nothing. */
  readonly signIn: SignIn;
  /** Whether it takes **Add Another Account**. */
  readonly many: boolean;
  /** What a token field asks for, for an app that takes one. */
  readonly tokenHint?: string;
  readonly accounts: readonly AccountView[];
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly on: boolean;
  }[];
  readonly url?: string;
  readonly command?: string;
  readonly host?: string;
  readonly headerNames?: readonly string[];
  readonly by: string;
  readonly at: number;
  readonly listedAt: number;
};

/** A catalog entry as the **Plugins** list shows it, and whether the workspace added it. */
export type CatalogItem = Pick<CatalogEntry, "id" | "title" | "line" | "category" | "site"> & {
  readonly featured: boolean;
  readonly many: boolean;
  readonly signIn: "oauth" | "token";
  /** The app's id once added: **✓ Added**. */
  readonly added?: string;
};

/** A token connector, as the old Settings screen read them; kept for one release. */
type LegacyConnectorView = {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly hosts: readonly string[];
  readonly header: string;
  readonly prefix: string;
  readonly by: string;
  readonly at: number;
};

/** An MCP server, as the old Settings screen read them; kept for one release. */
type LegacyServerView = {
  readonly id: string;
  readonly name: string;
  readonly transport: "http" | "command";
  readonly url: string;
  readonly command?: string;
  readonly tools: readonly string[];
  readonly by: string;
  readonly at: number;
  readonly listedAt: number;
};

/** What the screen shows. Never a credential. */
export type AppsView = {
  /** Whether the Worker's `SECRETS_KEY` is set: without it nothing can be connected or saved. */
  readonly ready: boolean;
  readonly apps: readonly AppView[];
  readonly catalog: readonly CatalogItem[];
  readonly logins: readonly VaultLoginSummary[];
  readonly forms: readonly Omit<SecureForm, "taskId" | "header" | "prefix">[];
  /** Mentioning or messaging a bot in Slack: the events URL, whether it is set up, and which bot answers. */
  readonly slack: SlackView;
  /** The old operations' shapes, for one release. */
  readonly connectors: readonly LegacyConnectorView[];
  readonly mcp: readonly LegacyServerView[];
};

export type AppsRequest =
  | { readonly op: "view" }
  | { readonly op: "install"; readonly catalog: string; readonly by: string }
  | { readonly op: "add-custom"; readonly input: CustomInput }
  | {
      readonly op: "sign-in";
      readonly app: string;
      readonly account?: string;
      readonly label?: string;
      /** The Connect card whose **Connect**, **Retry** or **Try again** started it. */
      readonly card?: string;
      readonly by: string;
    }
  | {
      readonly op: "save-token";
      readonly app: string;
      readonly token: string;
      readonly account?: string;
      readonly label?: string;
      readonly by: string;
    }
  | { readonly op: "remove-account"; readonly app: string; readonly account: string }
  | { readonly op: "remove-app"; readonly app: string }
  | { readonly op: "refresh-app"; readonly app: string }
  | { readonly op: "set-tools"; readonly app: string; readonly off: readonly string[] }
  | { readonly op: "add-connector"; readonly input: ConnectorInput; readonly by: string }
  | { readonly op: "remove-connector"; readonly id: string }
  | {
      readonly op: "add-mcp";
      readonly input: {
        readonly name: string;
        readonly url?: string;
        readonly command?: string;
        readonly token?: string;
      };
      readonly by: string;
    }
  | { readonly op: "refresh-mcp"; readonly id: string }
  | { readonly op: "remove-mcp"; readonly id: string }
  | {
      readonly op: "save-login";
      readonly input: {
        readonly site: string;
        readonly username: string;
        readonly password: string;
        readonly totp?: string;
      };
      readonly by: string;
    }
  | { readonly op: "remove-login"; readonly id: string }
  | {
      readonly op: "set-slack";
      readonly input: { readonly signingSecret?: string; readonly bot?: number };
      readonly by: string;
    }
  | { readonly op: "remove-slack" }
  | {
      readonly op: "answer-form";
      readonly id: string;
      readonly answer: FormAnswer;
      readonly by: string;
    };

export type AppsAnswer =
  | {
      readonly ok: true;
      readonly view: AppsView;
      /** A sign-in that started: the link the person's browser opens. */
      readonly signIn?: { readonly id: string; readonly url: string };
    }
  | { readonly ok: false; readonly status: 400 | 404 | 503; readonly error: string };

/** What the operations need from the Session. */
export type AppsHost = {
  readonly harness: Harness;
  readonly secrets: SecretBox;
  readonly catalog?: readonly CatalogEntry[];
  readonly mcp: McpRegistry;
  readonly mcpPort: () => McpPort;
  /** The workspace's bots: the conversations whose stored tools take the MCP servers' tools. */
  readonly bots: () => Promise<readonly ConversationId[]>;
  /** The workspace's computer, where a command MCP server runs; absent, none can be added. */
  readonly computer?: McpComputer["computer"];
  /** How adding a command server waits for it to listen; tests pass one that does not wait. */
  readonly wait?: McpComputer["wait"];
  /** The URL Slack's Events API calls for this workspace (src/slack.ts). */
  readonly slackUrl: () => string;
  /** The Worker's network to providers: sign-ins and revocations. */
  readonly fetch?: FetchLike;
  /** Which workspace this is, in a sign-in's link and state. */
  readonly selector?: WorkspaceSelector;
  /** The origin the person reached the workspace at, where the sign-in's callback is. */
  readonly origin?: () => string | undefined;
  /** The clock sign-ins and tokens expire by; tests pass their own. */
  readonly now?: () => number;
  /** Which client ID metadata document sign-ins use: the Worker's `OAUTH_CLIENT_DOCUMENT`. */
  readonly clientDocument?: string;
  readonly context: Context;
};

const catalogOf = (host: Pick<AppsHost, "catalog">) => host.catalog ?? CATALOG;

const depsOf = (host: AppsHost): AppsDeps => ({
  harness: host.harness,
  box: host.secrets,
  catalog: catalogOf(host),
  port: host.mcpPort(),
  computer: {
    ...(host.computer === undefined ? {} : { computer: host.computer }),
    ...(host.wait === undefined ? {} : { wait: host.wait }),
  },
  ...(host.fetch === undefined ? {} : { fetch: host.fetch }),
  context: host.context,
});

/** An app as the screen shows it. */
export function appView(app: InstalledApp, catalog: readonly CatalogEntry[]): AppView {
  const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
  const custom = app.custom;
  const off = new Set(app.off);
  return {
    id: app.id,
    name: app.name,
    title: app.title,
    ...(entry === undefined ? {} : { catalog: entry.id }),
    type: entry !== undefined ? "catalog" : (custom?.type ?? "api"),
    line:
      entry?.line ??
      (custom?.type === "command"
        ? `Runs \`${custom.command}\` on the computer`
        : custom?.type === "api"
          ? `Signs requests to ${custom.host}`
          : custom?.type === "remote"
            ? new URL(custom.url).host
            : ""),
    site: entry?.site ?? (custom?.type === "remote" ? new URL(custom.url).origin : ""),
    status: appStatus(app, catalog),
    signIn: signInOf(app, catalog),
    many:
      entry === undefined ? custom?.type === "remote" && custom.oauth : entry.accounts === "many",
    ...(entry?.connect.kind === "token" ? { tokenHint: entry.connect.hint } : {}),
    ...(custom?.type === "api" ? { tokenHint: `The key for ${custom.host}` } : {}),
    accounts: app.accounts.map(({ id, label, who, status, auth, by, at }) => ({
      id,
      label,
      who,
      status,
      auth,
      by,
      at,
    })),
    tools: app.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      on: !off.has(tool.name),
    })),
    ...(serverUrl(app, catalog) === undefined ? {} : { url: serverUrl(app, catalog)! }),
    ...(custom?.type === "command" ? { command: custom.command } : {}),
    ...(custom?.type === "api" ? { host: custom.host } : {}),
    ...(custom?.type === "remote" && custom.headerNames.length > 0
      ? { headerNames: custom.headerNames }
      : {}),
    by: app.by,
    at: app.at,
    listedAt: app.listedAt,
  };
}

export async function appsView(host: AppsHost): Promise<AppsView> {
  const { harness, context } = host;
  const catalog = catalogOf(host);
  const vault = await vaultView(harness, context);
  const apps = await readApps(harness, context);
  const signers = signersOf(apps, catalog);
  return {
    ready: host.secrets.ready,
    apps: apps.map((app) => appView(app, catalog)),
    catalog: listedEntries(catalog).map((entry) => {
      const added = apps.find((app) => app.catalog === entry.id)?.id;
      return {
        id: entry.id,
        title: entry.title,
        line: entry.line,
        category: entry.category,
        site: entry.site,
        featured: entry.featured === true,
        many: entry.accounts === "many",
        signIn: entry.connect.kind === "mcp" ? ("oauth" as const) : ("token" as const),
        ...(added === undefined ? {} : { added }),
      };
    }),
    logins: vault.logins,
    forms: vault.forms.map(formSummary),
    slack: await slackView(harness, host.slackUrl(), context),
    connectors: signers.flatMap((signer) =>
      signer.sign.kind === "token" && "hosts" in signer.scope && signer.account !== undefined
        ? [
            {
              id: signer.account,
              kind: signer.catalog ?? "http",
              label: signer.title,
              hosts: signer.scope.hosts,
              header: signer.sign.header,
              prefix: signer.sign.prefix,
              by: apps.find((app) => app.id === signer.app)?.by ?? "",
              at: apps.find((app) => app.id === signer.app)?.at ?? 0,
            },
          ]
        : [],
    ),
    mcp: apps.flatMap((app) => {
      const url = serverUrl(app, catalog);
      if (url === undefined) return [];
      return [
        {
          id: app.id,
          name: app.name,
          transport: app.custom?.type === "command" ? ("command" as const) : ("http" as const),
          url,
          ...(app.custom?.type === "command" ? { command: app.custom.command } : {}),
          tools: app.tools.map((tool) => tool.name),
          by: app.by,
          at: app.at,
          listedAt: app.listedAt,
        },
      ];
    }),
  };
}

/**
 * Installs the apps' MCP tools in the registry and enables them in every bot. Run at the session's start and after the
 * apps change; running it again changes nothing.
 */
export async function syncMcp(
  host: Pick<AppsHost, "harness" | "catalog" | "mcp" | "bots" | "context">,
): Promise<void> {
  const apps = await readApps(host.harness, host.context);
  host.mcp.refresh(serversOf(apps, catalogOf(host)));
  const names = host.mcp.tools().map((tool) => tool.name);
  if (names.length === 0) return;
  const bots = await host.bots();
  await host.harness.commit(async (tx) => {
    for (const id of bots)
      if ((await tx.conversation(id)) !== undefined) await enableTools(tx, id, names);
  }, host.context);
}

/** What a sign-in needs of the workspace: its documents, its box, its catalog and the Worker's network. */
export const oauthHostOf = (host: AppsHost): OAuthHost => ({
  harness: host.harness,
  box: host.secrets,
  catalog: catalogOf(host),
  fetch: host.fetch ?? ((each) => fetch(each)),
  ...(host.now === undefined ? {} : { now: host.now }),
  ...(host.clientDocument === undefined ? {} : { clientDocument: host.clientDocument }),
  context: host.context,
});

/**
 * The provider sent the browser back: the account is signed in, its server's tools are listed with it and enabled in
 * every bot, or the outcome says why not. A listing that fails leaves the account signed in: **Refresh** lists again.
 */
export async function completeSignIn(
  host: AppsHost,
  callback: Callback,
  report: (message: string, error: unknown) => void = () => {},
): Promise<CallbackOutcome> {
  const outcome = await finishSignIn(oauthHostOf(host), callback);
  if (outcome.kind !== "connected") {
    // A card's sign-in that failed leaves its call waiting, with the provider's words for **Retry**.
    if (outcome.record?.card !== undefined)
      await failCard(host.harness, outcome.record.card, outcome.error, host.context);
    return outcome;
  }
  try {
    await relistApp(depsOf(host), outcome.app, outcome.account);
  } catch (error) {
    report("Listing an app's tools after its sign-in failed", error);
  }
  await syncMcp(host);
  // The tools are in every bot before the call that asked wakes: it uses them in the same run.
  await wakeCards(host.harness, outcome.app, outcome.account, outcome.who, host.context);
  return outcome;
}

const refused = (error: unknown): AppsAnswer | undefined => {
  if (
    error instanceof ConnectorRefusal ||
    error instanceof McpRefusal ||
    error instanceof AppRefusal ||
    error instanceof SignInRefusal ||
    error instanceof VaultRefusal ||
    error instanceof SlackRefusal ||
    error instanceof SecretUnreadable
  )
    return { ok: false, status: 400, error: error.message };
  if (error instanceof SecretsUnavailable) return { ok: false, status: 503, error: error.message };
  return undefined;
};

/** Runs one request of a person's **Connect apps** or Vault screen, and answers with what it shows after it. */
export async function appsOperation(host: AppsHost, request: AppsRequest): Promise<AppsAnswer> {
  const { harness, context } = host;
  const done = async (): Promise<AppsAnswer> => ({ ok: true, view: await appsView(host) });
  const synced = async (): Promise<AppsAnswer> => {
    await syncMcp(host);
    return done();
  };
  const missing = (what: string): AppsAnswer => ({
    ok: false,
    status: 404,
    error: `No such ${what}`,
  });
  const deps = () => depsOf(host);
  try {
    switch (request.op) {
      case "view":
        return done();
      case "install":
        await installApp(deps(), { catalog: request.catalog, by: request.by });
        return synced();
      case "add-custom":
        await addCustomConnector(deps(), request.input);
        return synced();
      case "sign-in": {
        const origin = host.origin?.();
        if (origin === undefined || host.selector === undefined)
          return { ok: false, status: 400, error: "This workspace cannot start a sign-in here" };
        // A card's sign-in is for the card's account and label, whatever the request says.
        const card =
          request.card === undefined
            ? undefined
            : (await harness.snapshot(ConnectCards, context))?.cards.find(
                (each) => each.id === request.card && each.app === request.app,
              );
        if (request.card !== undefined && card === undefined) return missing("Connect card");
        const account = card === undefined ? request.account : card.account;
        const label = card === undefined ? request.label : card.label;
        const started = await startSignIn(oauthHostOf(host), {
          app: request.app,
          by: request.by,
          origin,
          selector: host.selector,
          ...(account === undefined ? {} : { account }),
          ...(label === undefined ? {} : { label }),
          ...(card === undefined ? {} : { card: card.id }),
        });
        if (card !== undefined)
          await cardSignIn(harness, card.id, started, (host.now ?? Date.now)(), context);
        return { ok: true, view: await appsView(host), signIn: started };
      }
      case "save-token":
        await saveTokenAccount(deps(), {
          app: request.app,
          token: request.token,
          by: request.by,
          ...(request.account === undefined ? {} : { account: request.account }),
          ...(request.label === undefined ? {} : { label: request.label }),
        });
        return synced();
      case "remove-account":
        return (await removeAccount(deps(), request.app, request.account))
          ? synced()
          : missing("account");
      case "remove-app":
        return (await removeApp(deps(), request.app)) ? synced() : missing("app");
      case "refresh-app":
        return (await relistApp(deps(), request.app)) === undefined ? missing("app") : synced();
      case "set-tools":
        return (await setToolsOff(deps(), request.app, request.off)) === undefined
          ? missing("app")
          : synced();
      case "add-connector":
        await addConnector(
          harness,
          host.secrets,
          { ...request.input, by: request.by },
          context,
          catalogOf(host),
        );
        return done();
      case "remove-connector":
        return (await removeConnector(harness, request.id, context, deps()))
          ? synced()
          : missing("app");
      case "add-mcp": {
        const { name, url, command, token } = request.input;
        if (
          (url === undefined || url.trim() === "") ===
          (command === undefined || command.trim() === "")
        )
          return {
            ok: false,
            status: 400,
            error: "Add an MCP server by its URL or by the command that starts it, not both",
          };
        const added = await addCustomConnector(
          deps(),
          command !== undefined && command.trim() !== ""
            ? { type: "command", name, command, by: request.by }
            : {
                type: "remote",
                name,
                url: url ?? "",
                by: request.by,
                ...(token === undefined ? {} : { token }),
              },
        );
        // The old sheet has no Authenticate: a server that signs in with its provider is added from Connect apps.
        if (added.custom?.type === "remote" && added.custom.oauth) {
          await removeApp(deps(), added.id);
          return {
            ok: false,
            status: 400,
            error: `${added.title} signs in with its provider: add it from Connect apps, where it has Authenticate`,
          };
        }
        return synced();
      }
      case "refresh-mcp":
        return (await relistApp(deps(), request.id)) === undefined
          ? missing("MCP server")
          : synced();
      case "remove-mcp":
        return (await removeApp(deps(), request.id)) ? synced() : missing("MCP server");
      case "save-login":
        await saveLogin(harness, host.secrets, { ...request.input, by: request.by }, context);
        return done();
      case "remove-login":
        return (await removeLogin(harness, request.id, context)) ? done() : missing("login");
      case "set-slack":
        await setSlack(harness, host.secrets, { ...request.input, by: request.by }, context);
        return done();
      case "remove-slack":
        return (await removeSlack(harness, context)) ? done() : missing("Slack setup");
      case "answer-form": {
        const answered = await answerForm(
          harness,
          host.secrets,
          { id: request.id, answer: request.answer, by: request.by },
          context,
        );
        return answered.ok ? done() : { ok: false, status: 400, error: answered.error };
      }
    }
  } catch (error) {
    const answer = refused(error);
    if (answer !== undefined) return answer;
    throw error;
  }
}

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

const KINDS: readonly ConnectorInput["kind"][] = ["github", "slack", "http"];

const strings = (
  value: unknown,
  ...keys: string[]
): Record<string, string | undefined> | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Record<string, string | undefined> = {};
  for (const key of keys) {
    const field: unknown = Reflect.get(value, key);
    if (field !== undefined && typeof field !== "string") return undefined;
    out[key] = field;
  }
  return out;
};

const optional = <K extends string>(key: K, value: string | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, string>>;

/** An added app's id: `app_…`, or the `mcp_…` of a server it was migrated from. */
const APP_ID = /^(?:app|mcp)_[0-9a-f]{16}$/u;

/** `/apps/<app>…`: remove it, sign an account in or out, list its tools again, or turn some off. */
async function parseApp(
  method: string,
  app: string,
  part: string | undefined,
  account: string | undefined,
  length: number,
  body: () => Promise<unknown>,
  by: string,
): Promise<AppsRequest | { readonly status: number; readonly error: string }> {
  if (part === undefined) {
    return method === "DELETE"
      ? { op: "remove-app", app }
      : { status: 405, error: "Method not allowed" };
  }
  if (part === "accounts" && account !== undefined && length === 3) {
    return method === "DELETE"
      ? { op: "remove-account", app, account }
      : { status: 405, error: "Method not allowed" };
  }
  if (method !== "POST" || length !== 2) return { status: 405, error: "Method not allowed" };
  if (part === "refresh") return { op: "refresh-app", app };
  const input = await body();
  if (part === "tools") {
    const off: unknown =
      typeof input === "object" && input !== null ? Reflect.get(input, "off") : undefined;
    if (!Array.isArray(off) || off.some((name) => typeof name !== "string"))
      return { status: 400, error: "Name the tools that stay off" };
    return { op: "set-tools", app, off: off as string[] };
  }
  if (part === "accounts") {
    const fields = strings(input ?? {}, "token", "label", "account", "card");
    if (fields === undefined)
      return { status: 400, error: "Sign an account in with its label, or its token" };
    const rest = {
      app,
      by,
      ...optional("label", fields.label),
      ...optional("account", fields.account),
    };
    if (fields.card !== undefined && fields.token === undefined)
      return { op: "sign-in", ...rest, card: fields.card };
    return fields.token === undefined
      ? { op: "sign-in", ...rest }
      : { op: "save-token", token: fields.token, ...rest };
  }
  return { status: 404, error: "Not found" };
}

/** **Add a custom connector**: a Remote HTTPS server or a Command, as Grok Bot's form has them. */
function parseCustom(
  input: unknown,
  by: string,
): AppsRequest | { readonly status: number; readonly error: string } {
  const fields = strings(input, "name", "type", "url", "clientId", "clientSecret", "command");
  const refusal = {
    status: 400,
    error: "Add a custom connector with a name and a Remote HTTPS server URL, or a command",
  };
  if (fields?.name === undefined) return refusal;
  const record = input as Record<string, unknown>;
  if (fields.type === "command") {
    const args: unknown = record.arguments ?? [];
    if (
      fields.command === undefined ||
      !Array.isArray(args) ||
      args.some((arg) => typeof arg !== "string")
    )
      return refusal;
    return {
      op: "add-custom",
      input: {
        type: "command",
        name: fields.name,
        command: fields.command,
        arguments: args as string[],
        by,
      },
    };
  }
  if (fields.type !== "remote" || fields.url === undefined) return refusal;
  const headers: unknown = record.headers ?? [];
  if (
    !Array.isArray(headers) ||
    headers.some((header) => strings(header, "name", "value")?.name === undefined)
  )
    return { status: 400, error: "Each HTTP header has a name and a value" };
  return {
    op: "add-custom",
    input: {
      type: "remote",
      name: fields.name,
      url: fields.url,
      headers: (headers as { name: string; value?: string }[]).map((header) => ({
        name: header.name,
        value: header.value ?? "",
      })),
      ...optional("clientId", fields.clientId),
      ...optional("clientSecret", fields.clientSecret),
      by,
    },
  };
}

/** The request a path and a body name, or the reason it names none. */
async function parse(
  request: Request,
  path: string,
  by: string,
): Promise<AppsRequest | { readonly status: number; readonly error: string }> {
  const segments = path.split("/").filter((segment) => segment !== "");
  const [collection, id, action] = segments;
  const method = request.method;
  const body = async (): Promise<unknown> =>
    method === "POST" ? await request.json().catch(() => null) : null;
  if (collection === undefined) {
    return method === "GET" ? { op: "view" } : { status: 405, error: "Method not allowed" };
  }
  // An app the workspace added: `/apps/<app>`, its accounts, its tools and its refresh.
  if (APP_ID.test(collection))
    return parseApp(method, collection, id, action, segments.length, body, by);
  if (collection === "catalog" && id !== undefined && action === undefined) {
    if (method !== "POST") return { status: 405, error: "Method not allowed" };
    return { op: "install", catalog: id, by };
  }
  if (collection === "custom" && id === undefined) {
    if (method !== "POST") return { status: 405, error: "Method not allowed" };
    return parseCustom(await body(), by);
  }
  if (collection === "slack" && id === undefined) {
    if (method === "DELETE") return { op: "remove-slack" };
    if (method !== "POST") return { status: 405, error: "Method not allowed" };
    const input = await body();
    const fields = strings(input, "signingSecret");
    const bot: unknown =
      typeof input === "object" && input !== null ? Reflect.get(input, "bot") : undefined;
    if (
      fields === undefined ||
      (bot !== undefined && (typeof bot !== "number" || !Number.isSafeInteger(bot))) ||
      (fields.signingSecret === undefined && bot === undefined)
    )
      return {
        status: 400,
        error: "Set up Slack with the app's signing secret, the bot that answers, or both",
      };
    return {
      op: "set-slack",
      by,
      input: {
        ...optional("signingSecret", fields.signingSecret),
        ...(bot === undefined ? {} : { bot: bot as number }),
      },
    };
  }
  if (method === "DELETE" && id !== undefined && action === undefined) {
    if (collection === "connectors") return { op: "remove-connector", id };
    if (collection === "mcp") return { op: "remove-mcp", id };
    if (collection === "logins") return { op: "remove-login", id };
  }
  if (method !== "POST") return { status: 405, error: "Method not allowed" };
  if (collection === "mcp" && id !== undefined && action === "refresh")
    return { op: "refresh-mcp", id };
  if (id !== undefined && collection !== "forms") return { status: 404, error: "Not found" };
  const input = await body();
  if (collection === "connectors") {
    const fields = strings(input, "kind", "credential", "label", "host", "header", "prefix");
    const kind = KINDS.find((each) => each === fields?.kind);
    if (fields === undefined || kind === undefined || fields.credential === undefined)
      return {
        status: 400,
        error: "Connect an app with its kind (github, slack or http) and its token",
      };
    return {
      op: "add-connector",
      by,
      input: {
        kind,
        credential: fields.credential,
        ...optional("label", fields.label),
        ...optional("host", fields.host),
        ...optional("header", fields.header),
        ...optional("prefix", fields.prefix),
      },
    };
  }
  if (collection === "mcp") {
    const fields = strings(input, "name", "url", "command", "token");
    if (fields?.name === undefined || (fields.url === undefined && fields.command === undefined))
      return {
        status: 400,
        error: "Add an MCP server with a name and its URL, or the command that starts it",
      };
    return {
      op: "add-mcp",
      by,
      input: {
        name: fields.name,
        ...optional("url", fields.url),
        ...optional("command", fields.command),
        ...optional("token", fields.token),
      },
    };
  }
  if (collection === "logins") {
    const fields = strings(input, "site", "username", "password", "totp");
    if (
      fields?.site === undefined ||
      fields.username === undefined ||
      fields.password === undefined
    )
      return { status: 400, error: "Save a login with its site, username and password" };
    return {
      op: "save-login",
      by,
      input: {
        site: fields.site,
        username: fields.username,
        password: fields.password,
        ...optional("totp", fields.totp),
      },
    };
  }
  if (collection === "forms" && id !== undefined && action === undefined) {
    if (typeof input === "object" && input !== null && Reflect.get(input, "decline") === true)
      return { op: "answer-form", id, by, answer: { decline: true } };
    const login = strings(input, "username", "password", "totp");
    if (login?.password !== undefined)
      return {
        op: "answer-form",
        id,
        by,
        answer: {
          username: login.username ?? "",
          password: login.password,
          ...optional("totp", login.totp),
        },
      };
    const secret = strings(input, "value");
    if (secret?.value !== undefined)
      return { op: "answer-form", id, by, answer: { value: secret.value } };
    return { status: 400, error: "Answer the form with its fields, or decline it" };
  }
  return { status: 404, error: "Not found" };
}

/** What the route reaches of a workspace's Session. */
export type AppsSession = { apps(request: AppsRequest, origin: string): Promise<AppsAnswer> };

/**
 * A signed-in person managing the workspace's apps: `GET /apps` shows them and the catalog; `POST /apps/catalog/<id>`
 * adds a catalog app; `POST /apps/custom` adds a custom connector; `POST /apps/<app>/accounts` starts a sign-in
 * (answering its link in `signIn`) or keeps a pasted token; `DELETE /apps/<app>/accounts/<account>` and
 * `DELETE /apps/<app>` sign out and remove; `POST /apps/<app>/refresh` lists its tools again and
 * `POST /apps/<app>/tools` turns some off. For one release the old operations stay beside them: `POST /apps/connectors`,
 * `/apps/mcp`, `/apps/logins` add one; `DELETE /apps/<collection>/<id>` removes one; `POST /apps/mcp/<id>/refresh`
 * lists a server's tools again; `POST /apps/forms/<id>` answers a Secure Form; `POST /apps/slack` sets the Slack app's
 * signing secret or the bot that answers there, and `DELETE /apps/slack` forgets them. Every answer is the screen's new
 * state.
 */
export async function appsApi(
  request: Request,
  session: AppsSession,
  by: string,
  path: string,
): Promise<Response> {
  const parsed = await parse(request, path, by);
  if ("status" in parsed) return reply({ error: parsed.error }, parsed.status);
  // The origin the person reached the workspace at: the Slack events URL the screen shows is on it.
  const answer = await session.apps(parsed, new URL(request.url).origin);
  if (!answer.ok) return reply({ error: answer.error }, answer.status);
  return reply(
    answer.signIn === undefined ? answer.view : { ...answer.view, signIn: answer.signIn },
    200,
  );
}

/** The path a person's Settings screen calls: `/api/apps` and below it. */
export const appsRoute = /^\/api\/apps(\/.*)?$/u;
