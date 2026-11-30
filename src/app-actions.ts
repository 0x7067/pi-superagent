import { copyDocumentValue } from "./document-draft.ts";
import { setTimeout as delay } from "node:timers/promises";
import { AppRefusal } from "./app-refusal.ts";
import { connectorName, connectorTitle, takenConnectorNames } from "./connector-title.ts";
import type { McpTool } from "./apps.ts";
import type { Context } from "@earendil-works/chord/context";
import { errorMessage, type Harness } from "@earendil-works/pi-durable";
import {
  type AppAccount,
  Apps,
  type CustomConnector,
  type InstalledApp,
  MAX_ACCOUNTS_PER_APP,
  MAX_APPS,
  readApps,
  serverUrl,
  signInOf,
  signersOf,
} from "./apps.ts";
import { CATALOG, type CatalogEntry, catalogEntry } from "./catalog.ts";
import {
  connectorHost,
  credentialHeaderName,
  credentialPrefix,
  credentialText,
  type FetchLike,
} from "./connectors.ts";
import {
  computerPort,
  cut,
  MAX_DESCRIPTION_CHARACTERS,
  MAX_INSTRUCTIONS_CHARACTERS,
  MAX_MCP_SERVERS,
  MAX_MCP_TOOLS_PER_SERVER,
  type McpComputer,
  type McpPort,
  McpSignInNeeded,
  mcpUrl,
  startCommandServer,
  commandServerOwner,
} from "./mcp.ts";
import { revokeAccount } from "./oauth.ts";
import { recordId, type SecretBox } from "./secrets.ts";

/**
 * What a person, a Secure Form or a bot does to the workspace's apps (src/apps.ts): add one from the catalog or as a
 * custom connector, sign an account in with a pasted token, turn tools off, list them again, and remove an account or
 * the app. A credential is sealed before the commit that keeps it, so the document never holds one in the clear.
 */

/** What the operations need. */
export type AppsDeps = {
  readonly harness: Pick<Harness, "commit" | "snapshot">;
  readonly box: SecretBox;
  readonly catalog?: readonly CatalogEntry[];
  /** How the Session reaches MCP servers, to list their tools. */
  readonly port?: McpPort;
  /** The workspace's computer, where a **Command** server runs. */
  readonly computer?: McpComputer;
  /** The network a revocation goes out on. */
  readonly fetch?: FetchLike;
  readonly context: Context;
};

const catalogOf = (deps: Pick<AppsDeps, "catalog">) => deps.catalog ?? CATALOG;

/** The hosts a pasted token of `app` would sign, refused when another app's token signs one of them already. */
function refuseSharedHosts(
  existing: readonly InstalledApp[],
  hosts: readonly string[],
  catalog: readonly CatalogEntry[],
  except?: string,
): void {
  for (const signer of signersOf(
    existing.filter((app) => app.id !== except),
    catalog,
  )) {
    if (!("hosts" in signer.scope)) continue;
    const shared = signer.scope.hosts.find((host) => hosts.includes(host));
    if (shared !== undefined)
      throw new AppRefusal(
        `${signer.title} already signs requests to ${shared}; remove it before connecting another credential for that host`,
      );
  }
}

/** The hosts a pasted token of `app` signs: its catalog entry's, its API's host, or its server's. */
function tokenHosts(app: InstalledApp, catalog: readonly CatalogEntry[]): string[] {
  const entry = app.catalog === undefined ? undefined : catalogEntry(catalog, app.catalog);
  if (entry?.connect.kind === "token") return [...entry.connect.hosts];
  if (app.custom?.type === "api") return [app.custom.host];
  if (app.custom?.type === "remote") return [new URL(app.custom.url).hostname];
  return [];
}

/**
 * The scope a server's credentials sign: its origin and path. A signer's scope ignores the query and a trailing slash
 * (`specificity` in src/connectors.ts), so two URLs that differ only there are one server.
 */
function signingScope(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}

/**
 * Refuses a second app at a server another app already reaches: its headers or token would sign the other's requests,
 * since a header signer names no account. A second account of the same server is **Add Another Account** on its app.
 */
function refuseSameServer(
  existing: readonly InstalledApp[],
  url: string,
  catalog: readonly CatalogEntry[],
): void {
  // A server on the workspace's computer takes no credential, so two apps may reach one.
  if (computerPort(new URL(url)) !== undefined) return;
  const scope = signingScope(url);
  for (const app of existing) {
    const other = serverUrl(app, catalog);
    if (other !== undefined && signingScope(other) === scope)
      throw new AppRefusal(
        `${app.title} already connects to ${other}; add another account to it instead of a second connector`,
      );
  }
}

/** A new account holding a pasted token. */
async function tokenAccount(
  box: SecretBox,
  token: string,
  input: { readonly label?: string; readonly by: string; readonly id?: string },
): Promise<AppAccount> {
  const id = input.id ?? recordId("acc");
  return {
    id,
    label: (input.label ?? "").trim(),
    who: "",
    auth: "token",
    status: "connected",
    secret: await box.seal(`account:${id}`, credentialText(token)),
    by: input.by,
    at: Date.now(),
  };
}

/** Adds a catalog app with no account yet: **Add**. Its sign-in comes after, with **Authenticate**. */
export async function installApp(
  deps: AppsDeps,
  input: { readonly catalog: string; readonly by: string },
): Promise<InstalledApp> {
  const catalog = catalogOf(deps);
  const entry = catalogEntry(catalog, input.catalog);
  if (entry === undefined || entry.verified === undefined)
    throw new AppRefusal(`No app named ${input.catalog} is in the catalog`);
  const now = Date.now();
  const app: InstalledApp = {
    id: recordId("app"),
    name: entry.id,
    title: entry.title,
    catalog: entry.id,
    accounts: [],
    tools: [],
    instructions: "",
    listedAt: 0,
    off: [],
    by: input.by,
    at: now,
  };
  return deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const same = doc.apps.find((each) => each.catalog === entry.id);
    if (same !== undefined) return copyDocumentValue(same);
    if (entry.connect.kind === "mcp") refuseSameServer(doc.apps, entry.connect.url, catalog);
    if (doc.apps.length >= MAX_APPS)
      throw new AppRefusal(`This workspace already has ${MAX_APPS} apps; remove one first`);
    doc.apps.push(app);
    return app;
  }, deps.context);
}

/**
 * Signs an account in with a pasted token: a catalog app that takes one (GitHub, Slack) or a custom **API**. An app
 * that takes one account replaces the one it has; `account` names one to replace.
 */
export async function saveTokenAccount(
  deps: AppsDeps,
  input: {
    readonly app: string;
    readonly token: string;
    readonly label?: string;
    readonly account?: string;
    readonly by: string;
  },
): Promise<InstalledApp> {
  const catalog = catalogOf(deps);
  const current = (await readApps(deps.harness, deps.context)).find((app) => app.id === input.app);
  if (current === undefined) throw new AppRefusal("No such app");
  const entry = current.catalog === undefined ? undefined : catalogEntry(catalog, current.catalog);
  const takesToken = signInOf(current, catalog) === "token";
  if (!takesToken) throw new AppRefusal(`${current.title} signs in with its provider, not a token`);
  const many = entry?.accounts === "many";
  const replaced = input.account ?? (many ? undefined : current.accounts[0]?.id);
  if (replaced !== undefined && !current.accounts.some((each) => each.id === replaced))
    throw new AppRefusal("No such account");
  // A bot picks an account by its label, so two accounts of one app never share one.
  const label = input.label?.trim() ?? "";
  if (label !== "" && current.accounts.some((each) => each.label === label && each.id !== replaced))
    throw new AppRefusal(`${current.title} already has an account labelled ${label}`);
  const account = await tokenAccount(deps.box, input.token, {
    by: input.by,
    ...(input.label === undefined ? {} : { label: input.label }),
  });
  return deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const app = doc.apps.find((each) => each.id === input.app);
    if (app === undefined) throw new AppRefusal("No such app");
    const index = app.accounts.findIndex((each) => each.id === replaced);
    if (index === -1) {
      if (app.accounts.length >= MAX_ACCOUNTS_PER_APP)
        throw new AppRefusal(`${app.title} already has ${MAX_ACCOUNTS_PER_APP} accounts`);
      // A new token for hosts another app's token signs would never be used: that one signs first.
      refuseSharedHosts(doc.apps, tokenHosts(app, catalog), catalog, app.id);
      app.accounts.push(account);
    } else app.accounts[index] = { ...account, label: account.label || app.accounts[index]!.label };
    return copyDocumentValue(app);
  }, deps.context);
}

/** What a person or a Secure Form gives to connect an API with a token: the compatibility form of today's connectors. */
export type ConnectorInput = {
  readonly kind: "github" | "slack" | "http";
  readonly credential: string;
  /** An `http` connector's name. */
  readonly label?: string;
  /** An `http` connector's host. */
  readonly host?: string;
  readonly header?: string;
  readonly prefix?: string;
};

/** What adding a token answers: the app, its new account, and the hosts it signs. */
export type ConnectorSummary = {
  readonly id: string;
  readonly account: string;
  readonly label: string;
  readonly hosts: readonly string[];
};

/**
 * Connects an API with a token: GitHub's or Slack's catalog app, or a custom **API** of a host, header and key. A host
 * another app's token already signs is refused, so one request is never signed by two apps.
 */
export async function addConnector(
  harness: Pick<Harness, "commit" | "snapshot">,
  box: SecretBox,
  input: ConnectorInput & { readonly by: string },
  context: Context,
  catalog: readonly CatalogEntry[] = CATALOG,
): Promise<ConnectorSummary> {
  const credential = credentialText(input.credential);
  const existing = await readApps(harness, context);
  if (input.kind !== "http") {
    const entry = catalogEntry(catalog, input.kind);
    if (entry?.connect.kind !== "token") throw new AppRefusal(`No ${input.kind} app`);
    const installed = existing.find((app) => app.catalog === entry.id);
    refuseSharedHosts(existing, entry.connect.hosts, catalog);
    const deps = { harness, box, catalog, context };
    const app = installed ?? (await installApp(deps, { catalog: entry.id, by: input.by }));
    const saved = await saveTokenAccount(deps, {
      app: app.id,
      token: credential,
      by: input.by,
    });
    return {
      id: saved.id,
      account: saved.accounts.at(-1)!.id,
      label: saved.title,
      hosts: entry.connect.hosts,
    };
  }
  const label = connectorTitle(input.label ?? "");
  if (label === undefined) throw new AppRefusal("Name the app in a few words, such as Linear");
  if (input.host === undefined) throw new AppRefusal("Name the host the token is for");
  const host = connectorHost(input.host);
  const header = credentialHeaderName(input.header?.trim() || "Authorization");
  const prefix = credentialPrefix(header, input.prefix);
  refuseSharedHosts(existing, [host], catalog);
  const account = await tokenAccount(box, credential, { by: input.by });
  const custom: CustomConnector = { type: "api", host, header, prefix };
  const id = recordId("app");
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    if (doc.apps.length >= MAX_APPS)
      throw new AppRefusal(`This workspace already connects ${MAX_APPS} apps; remove one first`);
    refuseSharedHosts(doc.apps, [host], catalog);
    doc.apps.push({
      id,
      name: connectorName(label, takenConnectorNames(doc.apps, catalog)),
      title: label,
      custom,
      accounts: [account],
      tools: [],
      instructions: "",
      listedAt: 0,
      off: [],
      by: input.by,
      at: account.at,
    });
  }, context);
  return { id, account: account.id, label, hosts: [host] };
}

/** What a person gives in **Add a custom connector**, or a bot in `add_mcp_server`. */
export type CustomInput =
  | {
      readonly type: "remote";
      readonly name: string;
      readonly url: string;
      readonly headers?: readonly { readonly name: string; readonly value: string }[];
      readonly clientId?: string;
      readonly clientSecret?: string;
      /** A bearer token for the server's host, as today's MCP servers took one. */
      readonly token?: string;
      readonly by: string;
    }
  | {
      readonly type: "command";
      readonly name: string;
      readonly command: string;
      readonly arguments?: readonly string[];
      readonly by: string;
    };

/** One shell word: an argument as the bridge's shell reads it back unchanged. */
const shellWord = (word: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;

/** A **Command** and its **Arguments** as the one shell line the bridge runs, each argument quoted. */
export const commandLine = (command: string, args: readonly string[] = []): string =>
  [command.trim(), ...args.map(shellWord)].join(" ");

const listed = (tools: readonly McpTool[]) =>
  tools.slice(0, MAX_MCP_TOOLS_PER_SERVER).map((tool) => ({
    name: tool.name,
    description: cut(tool.description, MAX_DESCRIPTION_CHARACTERS),
    inputSchema: tool.inputSchema,
  }));

function refuseCustomConnector(
  existing: readonly InstalledApp[],
  title: string,
  catalog: readonly CatalogEntry[],
): void {
  const servers = existing.filter((app) => serverUrl(app, catalog) !== undefined).length;
  if (servers >= MAX_MCP_SERVERS)
    throw new AppRefusal(
      `This workspace already has ${MAX_MCP_SERVERS} MCP servers; remove one first`,
    );
  if (existing.some((app) => app.title.toLowerCase() === title.toLowerCase()))
    throw new AppRefusal(`A connector named ${title} is already added`);
}

/**
 * Adds a custom connector. A **Remote HTTPS** server is asked for its tools at once: one that answers is
 * **Connected**, one that asks for a sign-in (401) is added **Needs auth** and signs in with OAuth, and one that does
 * neither is not added. A **Command** runs on the workspace's computer behind the bridge, and is added once it answers.
 */
export async function addCustomConnector(
  deps: AppsDeps,
  input: CustomInput,
): Promise<InstalledApp> {
  const catalog = catalogOf(deps);
  const title = connectorTitle(input.name);
  if (title === undefined) throw new AppRefusal("Name the connector in a few words, such as Docs");
  const existing = await readApps(deps.harness, deps.context);
  refuseCustomConnector(existing, title, catalog);
  const id = recordId("app");
  const now = Date.now();
  const port = deps.port;
  if (port === undefined) throw new AppRefusal("This workspace cannot reach MCP servers");
  let custom: CustomConnector;
  const accounts: AppAccount[] = [];
  let started: number | undefined;
  if (input.type === "command") {
    const command = commandLine(input.command, input.arguments);
    if (input.command.trim() === "")
      throw new AppRefusal("Give the command that starts the server");
    if (/[\r\n]/u.test(command)) throw new AppRefusal("A server's command is one line");
    const computer = deps.computer?.computer?.();
    if (computer === undefined)
      throw new AppRefusal("This workspace has no computer to run a server's command on");
    const taken = existing.flatMap((app) => {
      const each =
        app.custom?.type === "command" ? computerPort(new URL(app.custom.url)) : undefined;
      return each === undefined ? [] : [each];
    });
    const url = await startCommandServer(
      computer,
      id,
      command,
      taken,
      deps.computer?.wait ?? delay,
    );
    started = computerPort(url);
    custom = { type: "command", command, url: url.href, reservedPort: true };
  } else {
    const url = mcpUrl(input.url);
    const local = computerPort(url) !== undefined;
    const headers = (input.headers ?? []).filter((header) => header.name.trim() !== "");
    if (local && (headers.length > 0 || (input.token ?? "").trim() !== ""))
      throw new AppRefusal("A server on the workspace's computer takes no credentials");
    const pairs = headers.map(
      ({ name: header, value }) => [credentialHeaderName(header), credentialText(value)] as const,
    );
    const clientId = input.clientId?.trim() ?? "";
    const clientSecret = input.clientSecret?.trim() ?? "";
    if (clientSecret !== "" && clientId === "")
      throw new AppRefusal("A Client Secret goes with its Client ID");
    custom = {
      type: "remote",
      url: url.href,
      headerNames: pairs.map(([header]) => header),
      ...(pairs.length === 0
        ? {}
        : { headers: await deps.box.seal(`app:${id}:headers`, JSON.stringify(pairs)) }),
      oauth: false,
      ...((input.token?.trim() ?? "") === "" ? {} : { token: true as const }),
      ...(clientId === "" ? {} : { clientId }),
      ...(clientSecret === ""
        ? {}
        : { clientSecret: await deps.box.seal(`app:${id}:client`, clientSecret) }),
    };
    const token = input.token?.trim() ?? "";
    if (token !== "") {
      refuseSharedHosts(existing, [url.hostname], catalog);
      accounts.push(await tokenAccount(deps.box, token, { by: input.by }));
    }
  }
  const stop = async () => {
    if (started !== undefined)
      await deps.computer?.computer?.()?.servers?.release(commandServerOwner(id));
  };
  // Kept before it is asked, so the listing is signed with what it was given; taken away again if it does not answer.
  try {
    await deps.harness.commit(async (tx) => {
      const doc = await tx.doc(Apps);
      if (doc.apps.length >= MAX_APPS)
        throw new AppRefusal(`This workspace already has ${MAX_APPS} apps; remove one first`);
      refuseCustomConnector(doc.apps, title, catalog);
      refuseSameServer(doc.apps, custom.url, catalog);
      doc.apps.push({
        id,
        name: connectorName(title, takenConnectorNames(doc.apps, catalog)),
        title,
        custom,
        accounts,
        tools: [],
        instructions: "",
        listedAt: 0,
        off: [],
        by: input.by,
        at: now,
      });
    }, deps.context);
  } catch (error) {
    await stop();
    throw error;
  }
  const url = custom.url;
  try {
    const answer = await port.list(url, deps.context.abortSignal);
    return await deps.harness.commit(async (tx) => {
      const doc = await tx.doc(Apps);
      const stored = doc.apps.find((each) => each.id === id);
      if (stored === undefined)
        throw new AppRefusal("The connector was removed while it was added");
      stored.tools = listed(answer.tools);
      stored.instructions = cut(answer.instructions, MAX_INSTRUCTIONS_CHARACTERS);
      stored.listedAt = Date.now();
      return copyDocumentValue(stored);
    }, deps.context);
  } catch (error) {
    if (error instanceof McpSignInNeeded && custom.type === "remote" && accounts.length === 0)
      return deps.harness.commit(async (tx) => {
        const doc = await tx.doc(Apps);
        const stored = doc.apps.find((each) => each.id === id);
        if (stored === undefined)
          throw new AppRefusal("The connector was removed while it was added");
        stored.custom = { ...custom, oauth: true };
        return copyDocumentValue(stored);
      }, deps.context);
    await deps.harness.commit(async (tx) => {
      const doc = await tx.doc(Apps);
      doc.apps = doc.apps.filter((each) => each.id !== id);
    }, deps.context);
    await stop();
    throw new AppRefusal(
      `${custom.type === "command" ? custom.command : url} did not answer as an MCP server: ${errorMessage(error)}`,
    );
  }
}

/**
 * Lists an app's tools again, signed with `account` (its default otherwise): after a sign-in, and on **Refresh**. A
 * tool listed for the first time is on; the ones the person turned off stay off.
 */
export async function relistApp(
  deps: AppsDeps,
  id: string,
  account?: string,
): Promise<InstalledApp | undefined> {
  const catalog = catalogOf(deps);
  const app = (await readApps(deps.harness, deps.context)).find((each) => each.id === id);
  if (app === undefined) return undefined;
  const url = serverUrl(app, catalog);
  if (url === undefined || deps.port === undefined) return app;
  let answer: { tools: McpTool[]; instructions: string };
  try {
    answer = await deps.port.list(url, deps.context.abortSignal, account);
  } catch (error) {
    throw new AppRefusal(`${app.title} did not answer: ${errorMessage(error)}`);
  }
  return deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const stored = doc.apps.find((each) => each.id === id);
    if (stored === undefined) return undefined;
    stored.tools = listed(answer.tools);
    stored.instructions = cut(answer.instructions, MAX_INSTRUCTIONS_CHARACTERS);
    stored.listedAt = Date.now();
    return copyDocumentValue(stored);
  }, deps.context);
}

/** Turns an app's tools off (or on again): `off` is every name that stays off. */
export async function setToolsOff(
  deps: AppsDeps,
  id: string,
  off: readonly string[],
): Promise<InstalledApp | undefined> {
  return deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const stored = doc.apps.find((each) => each.id === id);
    if (stored === undefined) return undefined;
    const names = new Set(stored.tools.map((tool) => tool.name));
    stored.off = [...new Set(off)].filter((name) => names.has(name));
    return copyDocumentValue(stored);
  }, deps.context);
}

/**
 * Removes one account: its token is revoked at the provider when it has an endpoint for it, and deleted whether or not
 * the provider answered. An app left with no account stays added; one that needs a sign-in is then **Needs auth** and
 * its tools leave every bot.
 */
export async function removeAccount(
  deps: AppsDeps,
  id: string,
  accountId: string,
): Promise<boolean> {
  const app = (await readApps(deps.harness, deps.context)).find((each) => each.id === id);
  const account = app?.accounts.find((each) => each.id === accountId);
  if (app === undefined || account === undefined) return false;
  if (deps.box.ready)
    await revokeAccount(deps.box, account, deps.fetch ?? ((request) => fetch(request)));
  return deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const stored = doc.apps.find((each) => each.id === id);
    if (stored === undefined) return false;
    const before = stored.accounts.length;
    stored.accounts = stored.accounts.filter((each) => each.id !== accountId);
    return stored.accounts.length < before;
  }, deps.context);
}

/**
 * Removes an app: every account's token is revoked and deleted, its tools leave every bot, a **Command** server stops,
 * and the choices made on its page are forgotten. True when one was removed.
 */
export async function removeApp(deps: AppsDeps, id: string): Promise<boolean> {
  const app = (await readApps(deps.harness, deps.context)).find((each) => each.id === id);
  if (app === undefined) return false;
  const network = deps.fetch ?? ((request: Request) => fetch(request));
  if (deps.box.ready)
    await Promise.all(app.accounts.map((account) => revokeAccount(deps.box, account, network)));
  const removed = await deps.harness.commit(async (tx) => {
    const doc = await tx.doc(Apps);
    const before = doc.apps.length;
    doc.apps = doc.apps.filter((each) => each.id !== id);
    return doc.apps.length < before;
  }, deps.context);
  const started =
    app.custom?.type === "command" ? computerPort(new URL(app.custom.url)) : undefined;
  if (removed && started !== undefined && app.custom?.type === "command") {
    const servers = deps.computer?.computer?.()?.servers;
    // A reset also reserves legacy apps' saved ports. Release the owner first, and only use the old port-addressed
    // removal for a legacy listener that still has no reservation.
    const previouslyOwned = await servers?.release(commandServerOwner(id));
    if (app.custom.reservedPort !== true && previouslyOwned === false) await servers?.stop(started);
  }
  return removed;
}

/**
 * Removes what an id names: an account, and its app with it when the app is only that token (a custom **API**, or a
 * catalog app that takes a token); or an app. The compatibility form of removing a connector or a server.
 */
export async function removeConnector(
  harness: Pick<Harness, "commit" | "snapshot">,
  id: string,
  context: Context,
  deps: Partial<AppsDeps> = {},
): Promise<boolean> {
  const all = await readApps(harness, context);
  const owner = all.find((app) => app.id === id || app.accounts.some((each) => each.id === id));
  if (owner === undefined) return false;
  const full: AppsDeps = {
    harness,
    // Without the box nothing is revoked at a provider: a pasted token has nothing to revoke.
    box: deps.box ?? { ready: false, seal: async () => "", open: async () => "" },
    context,
    ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }),
    ...(deps.computer === undefined ? {} : { computer: deps.computer }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  };
  const onlyToken = owner.accounts.length <= 1 && serverUrl(owner, catalogOf(full)) === undefined;
  if (owner.id === id || onlyToken) return removeApp(full, owner.id);
  return removeAccount(full, owner.id, id);
}
