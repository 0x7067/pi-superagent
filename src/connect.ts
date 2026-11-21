import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  section,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { addCustomConnector, installApp, removeApp } from "./app-actions.ts";
import { answersBackgroundTurn, BACKGROUND_EXPIRY_MS, type Outward } from "./approvals.ts";
import { appStatus, type InstalledApp, readApps, signInOf } from "./apps.ts";
import {
  CATALOG,
  type CatalogEntry,
  catalogEntry,
  listedEntries,
  searchCatalog,
} from "./catalog.ts";
import { AppConnected, ConnectCards, CONNECTED_KEY } from "./connect-cards.ts";
import { McpRefusal } from "./mcp.ts";
import { type AppsHost, syncMcp } from "./workspace-apps.ts";

/**
 * A bot connects apps for the person (docs/adr/0002-connectors.md, "A bot adds an app or a server"), as Grok Bot's do
 * ("Add the Linear app" … "shows a **Connect** card when the app needs you to sign in",
 * https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app):
 *
 * - `connect_app` shows the app's **Connect** card and waits for the sign-in, a day for a person's own request and 30
 *   minutes for background work, as approval cards do; the app's tools are enabled before it returns.
 * - `add_app` finds the app in the catalog, adds it, and connects it the same way.
 * - `add_mcp_server` adds a custom connector by URL or command; the approvals gate shows what it is and asks first.
 * - `remove_app` signs the person out of an app, so the approvals gate asks first.
 */

export const CONNECT_APP_TOOL_NAME = "connect_app";
export const ADD_APP_TOOL_NAME = "add_app";
export const ADD_MCP_SERVER_TOOL_NAME = "add_mcp_server";
export const REMOVE_APP_TOOL_NAME = "remove_app";

/** How long a Connect card waits for a person's own request. */
export const CONNECT_WAIT_MS = 24 * 60 * 60 * 1000;
/** How many Connect cards may wait at once. */
export const MAX_OPEN_CARDS = 10;

/** What the tools need from the Session: the operations on its apps, which a person's screen runs too. */
export type ConnectToolsConfig = {
  readonly apps: () => AppsHost | undefined;
  readonly catalog?: readonly CatalogEntry[];
};

const answer = (line: string, isError = false) => ({
  output: [{ type: "text" as const, text: line }],
  details: null,
  ...(isError ? { isError: true } : {}),
});

/** The app a bot names: its id, its short name, its title, or its catalog entry's id. */
export function findApp(apps: readonly InstalledApp[], name: string): InstalledApp | undefined {
  const wanted = name.trim().toLowerCase();
  return apps.find(
    (app) =>
      app.id === name.trim() ||
      app.name === wanted ||
      app.title.toLowerCase() === wanted ||
      app.catalog === wanted,
  );
}

const cardId = (taskId: TaskId): string => `card_${taskId}`;

/** The checkpoint of a parked call: the card it opened. */
type CardCheckpoint = { readonly card: string };

type Api = ToolExecutionApi<null, CardCheckpoint>;

type ConnectArgs = {
  readonly app: string;
  readonly account?: string;
  readonly reason: string;
};

/**
 * What a connect call does once it knows its app: answers at once when there is nothing to sign in, or opens the card
 * and parks. Shared by `connect_app`, `add_app` and `add_mcp_server`.
 */
async function connectOrPark(
  app: InstalledApp,
  catalog: readonly CatalogEntry[],
  args: { readonly account?: string; readonly reason: string },
  api: Api,
  context: Context,
  added: string,
) {
  const signIn = signInOf(app, catalog);
  const label = args.account?.trim() ?? "";
  const named = app.accounts.find(
    (each) => each.label.toLowerCase() === label.toLowerCase() && label !== "",
  );
  const status = appStatus(app, catalog);
  if (signIn === "token")
    return answer(
      `${added}${app.title} connects with a token, not a sign-in: ask the person to paste it on the app's page in ` +
        "Connect apps; never ask for it in the chat.",
    );
  if (signIn === "none")
    return answer(
      `${added}${app.title} needs no sign-in: its tools are ready from your next step.`,
    );
  if (status === "connected" && (label === "" || named?.status === "connected"))
    return answer(
      `${added}${app.title} is already connected${named === undefined ? "" : ` as ${named.label}`}; its tools are ready.`,
    );
  const id = cardId(api.taskId);
  const background = await api.commit(
    (tx) => answersBackgroundTurn(tx, api.conversationId),
    context,
  );
  const now = api.now();
  await api.commit(async (tx) => {
    const doc = await tx.doc(ConnectCards);
    if (doc.cards.some((card) => card.id === id)) return;
    if (doc.cards.length >= MAX_OPEN_CARDS)
      throw new Error(
        `${MAX_OPEN_CARDS} Connect cards already wait for the person; wait for them before asking for more`,
      );
    doc.cards.push({
      id,
      conversationId: api.conversationId,
      taskId: api.taskId,
      app: app.id,
      ...(named === undefined ? {} : { account: named.id }),
      label: named === undefined ? label : named.label,
      reason: args.reason.trim(),
      askedAt: now,
    });
  }, context);
  return {
    sleep: {
      checkpoint: { card: id },
      signals: [AppConnected.key(CONNECTED_KEY)],
      until: now + (background ? BACKGROUND_EXPIRY_MS : CONNECT_WAIT_MS),
    },
  };
}

/** The wake of a parked connect call: the card goes, and the call says how its wait ended. */
async function woken(api: Api, context: Context, asked: string) {
  const state = await api.readSignal(AppConnected, CONNECTED_KEY, context);
  const id = cardId(api.taskId);
  // The app's own name, as the person reads it on the card, rather than the words the bot asked with.
  const card = (await api.snapshot(ConnectCards, context))?.cards.find((each) => each.id === id);
  const app = (await readApps(api, context)).find((each) => each.id === card?.app);
  const title = app?.title ?? asked;
  await api.commit(async (tx) => {
    const doc = await tx.doc(ConnectCards);
    doc.cards = doc.cards.filter((card) => card.id !== id);
  }, context);
  if (state === undefined || "expired" in state)
    return answer(`Nobody connected ${title} in time. Ask again only if it is still needed.`, true);
  if (state.value.outcome === "dismissed")
    return answer(`The person wrote a new message instead of connecting ${title}. Read it.`, true);
  const who = state.value.who ?? "";
  return answer(
    `${title} is connected${who === "" ? "" : ` as ${who}`}; its tools are ready from your next step.`,
  );
}

const removeCard = async (api: Api, context: Context) => {
  const id = api.checkpoint?.card ?? cardId(api.taskId);
  await api.commit(async (tx) => {
    const doc = await tx.doc(ConnectCards);
    doc.cards = doc.cards.filter((card) => card.id !== id);
  }, context);
};

const hostOf = (config: ConnectToolsConfig): AppsHost => {
  const host = config.apps();
  if (host === undefined) throw new Error("This workspace's apps are not open yet");
  return host;
};

const depsOf = (host: AppsHost, catalog: readonly CatalogEntry[]) => ({
  harness: host.harness,
  box: host.secrets,
  catalog,
  port: host.mcpPort(),
  computer: {
    ...(host.computer === undefined ? {} : { computer: host.computer }),
    ...(host.wait === undefined ? {} : { wait: host.wait }),
  },
  ...(host.fetch === undefined ? {} : { fetch: host.fetch }),
  context: host.context,
});

const ACCOUNT = opt(
  str({
    maxLength: 40,
    description:
      "The account: the label of one the app has, to sign it in again, or a new label (work, personal) for another",
  }),
);
const REASON = str({
  minLength: 1,
  maxLength: 300,
  description: "Why you need it, in one sentence the person reads on the card",
});

/** `connect_app`: the app's Connect card, and a wait for the person's sign-in. */
export function createConnectAppTool(
  config: ConnectToolsConfig,
): ToolRegistration<object, null, CardCheckpoint> {
  const catalog = config.catalog ?? CATALOG;
  return {
    name: CONNECT_APP_TOOL_NAME,
    // A person signs in on the card, which only the model's call can wait for.
    callers: ["model"],
    description:
      "Show the person an app's Connect card and wait while they sign in with the provider: for an app the " +
      "workspace has that needs a sign-in (Needs auth or Disconnected), or one from the catalog, which this adds " +
      "first. Name an account by its label to sign that one in again, or give a new label (work, personal) for " +
      "another account of an app that takes several. The call waits until they finish, up to a day, and the app's " +
      "tools are ready when it returns. Use it instead of signing in on the app's site in the browser.",
    parameters: obj({
      app: str({
        minLength: 1,
        maxLength: 80,
        description:
          "The app: its name as the connected apps section lists it, or a catalog app's id",
      }),
      account: ACCOUNT,
      reason: REASON,
    }),
    replay: "safe",
    execute: async (args: ConnectArgs, api, context) => {
      const title = args.app;
      if (api.wake !== undefined) return woken(api, context, title);
      const host = hostOf(config);
      let app = findApp(await readApps(host.harness, context), args.app);
      let added = "";
      if (app === undefined) {
        const entry =
          catalogEntry(listedEntries(catalog), args.app.trim().toLowerCase()) ??
          searchCatalog(catalog, args.app)[0];
        if (entry === undefined)
          return answer(
            `No app named ${args.app} is added or in the catalog. Use add_mcp_server for a server by its URL.`,
            true,
          );
        app = await installApp(depsOf(host, catalog), { catalog: entry.id, by: "a bot" });
        await syncMcp(host);
        added = `Added ${app.title}. `;
      }
      return connectOrPark(app, catalog, args, api, context, added);
    },
    cancel: async (_args, api, context) => removeCard(api, context),
  };
}

/** `add_app`: "Add the Linear app": the catalog's best match, added and connected. */
export function createAddAppTool(
  config: ConnectToolsConfig,
): ToolRegistration<object, null, CardCheckpoint> {
  const catalog = config.catalog ?? CATALOG;
  return {
    name: ADD_APP_TOOL_NAME,
    callers: ["model"],
    description:
      'Add an app from the catalog by what the person calls it ("Add the Linear app"), then show its Connect card ' +
      "when it needs a sign-in and wait for it, as connect_app does. Adding a catalog app asks nothing: it reaches " +
      "nothing until the person signs in. For a server that is not in the catalog, use add_mcp_server.",
    parameters: obj({
      query: str({ minLength: 1, maxLength: 80, description: "The app, as the person named it" }),
      account: ACCOUNT,
      reason: REASON,
    }),
    replay: "safe",
    execute: async (args: { query: string; account?: string; reason: string }, api, context) => {
      if (api.wake !== undefined) return woken(api, context, args.query);
      const host = hostOf(config);
      const entry = searchCatalog(catalog, args.query)[0];
      if (entry === undefined)
        return answer(
          `No catalog app matches "${args.query}". The catalog has: ${listedEntries(catalog)
            .map((each) => each.title)
            .join(", ")}. A server that is not in it is added with add_mcp_server.`,
          true,
        );
      const existing = (await readApps(host.harness, context)).find(
        (app) => app.catalog === entry.id,
      );
      const app =
        existing ?? (await installApp(depsOf(host, catalog), { catalog: entry.id, by: "a bot" }));
      if (existing === undefined) await syncMcp(host);
      return connectOrPark(
        app,
        catalog,
        args,
        api,
        context,
        existing === undefined ? `Added ${app.title}. ` : "",
      );
    },
    cancel: async (_args, api, context) => removeCard(api, context),
  };
}

type ServerArgs = {
  readonly name: string;
  readonly url?: string;
  readonly command?: string;
  readonly arguments?: string[];
  readonly reason: string;
};

/** `add_mcp_server`: a custom connector by URL or by a command on the computer. */
export function createAddMcpServerTool(
  config: ConnectToolsConfig,
): ToolRegistration<object, null, CardCheckpoint> {
  const catalog = config.catalog ?? CATALOG;
  return {
    name: ADD_MCP_SERVER_TOOL_NAME,
    callers: ["model"],
    description:
      "Add an MCP server that is not in the catalog, for every bot of the workspace: by its https URL, or by the " +
      "command that starts it on the workspace's computer (with its arguments). The person is asked first. A server " +
      "that asks for a sign-in shows its Connect card and the call waits for it; one on a private network is refused.",
    parameters: obj({
      name: str({ minLength: 1, maxLength: 60, description: "What to call it, such as Docs" }),
      url: opt(str({ maxLength: 2_048, description: "The server's https:// URL" })),
      command: opt(
        str({ maxLength: 1_000, description: "The command that starts a stdio server" }),
      ),
      arguments: opt(
        arr(str({ maxLength: 500 }), { description: "The command's arguments, one each" }),
      ),
      reason: REASON,
    }),
    replay: "safe",
    execute: async (args: ServerArgs, api, context) => {
      if (api.wake !== undefined) return woken(api, context, args.name);
      const host = hostOf(config);
      const hasUrl = (args.url ?? "").trim() !== "";
      const hasCommand = (args.command ?? "").trim() !== "";
      if (hasUrl === hasCommand)
        return answer("Give the server's URL or its command, not both.", true);
      let app: InstalledApp;
      try {
        app = await addCustomConnector(
          depsOf(host, catalog),
          hasUrl
            ? { type: "remote", name: args.name, url: args.url ?? "", by: "a bot" }
            : {
                type: "command",
                name: args.name,
                command: args.command ?? "",
                arguments: args.arguments ?? [],
                by: "a bot",
              },
        );
      } catch (error) {
        if (error instanceof McpRefusal) return answer(error.message, true);
        throw error;
      }
      await syncMcp(host);
      return connectOrPark(
        app,
        catalog,
        { reason: args.reason },
        api,
        context,
        `Added ${app.title} (tools named mcp__${app.name}__<tool>). `,
      );
    },
    cancel: async (_args, api, context) => removeCard(api, context),
  };
}

/** `remove_app`: signs the person out of an app and removes it, after the approvals gate asks. */
export function createRemoveAppTool(config: ConnectToolsConfig): ToolRegistration {
  const catalog = config.catalog ?? CATALOG;
  return {
    name: REMOVE_APP_TOOL_NAME,
    description:
      "Remove an app from the workspace: its accounts are signed out at the provider and its tools leave every bot. " +
      "The person is asked first. Only when they ask for it.",
    parameters: obj({ app: str({ minLength: 1, maxLength: 80, description: "The app's name" }) }),
    execute: async (args: { app: string }, _api, context) => {
      const host = hostOf(config);
      const app = findApp(await readApps(host.harness, context), args.app);
      if (app === undefined) return answer(`No app named ${args.app} is added.`, true);
      await removeApp(depsOf(host, catalog), app.id);
      await syncMcp(host);
      return answer(`Removed ${app.title}: its accounts are signed out and its tools are gone.`);
    },
  };
}

/** Adding a server and removing an app are the person's to allow: the approvals gate shows what and asks. */
export const connectOutward: Outward = {
  [ADD_MCP_SERVER_TOOL_NAME]: (args) => {
    const url = typeof args.url === "string" ? args.url : "";
    const command = typeof args.command === "string" ? args.command : "";
    const argv = Array.isArray(args.arguments) ? args.arguments.join(" ") : "";
    const name = typeof args.name === "string" ? args.name : "";
    const target = url !== "" ? url : `${command} ${argv}`.trim();
    return {
      kind: "action",
      action: ADD_MCP_SERVER_TOOL_NAME,
      target,
      title: `Add the MCP server ${name}`,
      inputs: [
        { label: "Name", value: name },
        url !== "" ? { label: "Server URL", value: url } : { label: "Command", value: target },
      ],
    };
  },
  [REMOVE_APP_TOOL_NAME]: (args) => {
    const app = typeof args.app === "string" ? args.app : "";
    return {
      kind: "delete",
      action: REMOVE_APP_TOOL_NAME,
      target: app,
      title: `Remove ${app} and sign out of it`,
      inputs: [{ label: "App", value: app }],
    };
  },
};

/** The prompt's account of how a bot connects apps. */
export function renderConnecting(catalog: readonly CatalogEntry[]): string {
  return (
    'To connect an app for the person, call `add_app` ("Add the Linear app") or, for one the workspace has that ' +
    "needs a sign-in, `connect_app`: the person signs in on a Connect card and the call waits; never ask for a " +
    "password or a token in the chat. When you reach a sign-in page of a site that has an app, use the app if it " +
    "is connected, or call `connect_app` instead of signing in through the browser. A server that is not in the " +
    "catalog is added with `add_mcp_server`. Catalog apps: " +
    listedEntries(catalog)
      .map((entry) => entry.id)
      .join(", ") +
    "."
  );
}

/** The tools that connect apps, and their section. */
export function createConnectExtension(config: ConnectToolsConfig) {
  const catalog = config.catalog ?? CATALOG;
  const tools = [
    createConnectAppTool(config) as ToolRegistration,
    createAddAppTool(config) as ToolRegistration,
    createAddMcpServerTool(config) as ToolRegistration,
    createRemoveAppTool(config),
  ];
  return {
    extension: defineExtension({
      name: "connect",
      tools,
      sections: [section("connect", () => renderConnecting(catalog))],
    }),
    tools,
  };
}
