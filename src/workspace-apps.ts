import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  addConnector,
  ConnectorRefusal,
  type ConnectorInput,
  type ConnectorKind,
  type ConnectorSummary,
  listConnectors,
  removeConnector,
} from "./connectors.ts";
import {
  addMcpServer,
  enableTools,
  listMcpServers,
  type McpComputer,
  McpRefusal,
  type McpPort,
  type McpRegistry,
  type McpServerSummary,
  McpServers,
  refreshMcpServer,
  removeMcpServer,
} from "./mcp.ts";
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
 * The workspace's apps as a person manages them, in Settings: connected apps, MCP servers and the vault, and the
 * Secure Forms a bot is waiting on. The Session holds them; this module is what its one RPC method runs, and the HTTP
 * route a person's app calls. Credentials come in over HTTPS from the app and go out of here only sealed.
 */

/** What the Settings screen shows. Never a credential. */
export type AppsView = {
  /** Whether the Worker's `SECRETS_KEY` is set: without it nothing can be connected or saved. */
  readonly ready: boolean;
  readonly connectors: readonly ConnectorSummary[];
  readonly mcp: readonly McpServerSummary[];
  readonly logins: readonly VaultLoginSummary[];
  readonly forms: readonly Omit<SecureForm, "taskId" | "header" | "prefix">[];
  /** Mentioning or messaging a bot in Slack: the events URL, whether it is set up, and which bot answers. */
  readonly slack: SlackView;
};

export type AppsRequest =
  | { readonly op: "view" }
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
  | { readonly ok: true; readonly view: AppsView }
  | { readonly ok: false; readonly status: 400 | 404 | 503; readonly error: string };

/** What the operations need from the Session. */
export type AppsHost = {
  readonly harness: Harness;
  readonly secrets: SecretBox;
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
  readonly context: Context;
};

const mcpComputer = (host: AppsHost): McpComputer => ({
  ...(host.computer === undefined ? {} : { computer: host.computer }),
  ...(host.wait === undefined ? {} : { wait: host.wait }),
});

export async function appsView(host: AppsHost): Promise<AppsView> {
  const { harness, context } = host;
  const vault = await vaultView(harness, context);
  return {
    ready: host.secrets.ready,
    connectors: await listConnectors(harness, context),
    mcp: await listMcpServers(harness, context),
    logins: vault.logins,
    forms: vault.forms.map(formSummary),
    slack: await slackView(harness, host.slackUrl(), context),
  };
}

/**
 * Installs the servers' tools in the registry and enables them in every bot. Run at the session's start and after the
 * list changes; running it again changes nothing.
 */
export async function syncMcp(host: AppsHost): Promise<void> {
  const servers = (await host.harness.snapshot(McpServers, host.context))?.servers ?? [];
  host.mcp.refresh(servers);
  const names = host.mcp.tools().map((tool) => tool.name);
  if (names.length === 0) return;
  const bots = await host.bots();
  await host.harness.commit(async (tx) => {
    for (const id of bots)
      if ((await tx.conversation(id)) !== undefined) await enableTools(tx, id, names);
  }, host.context);
}

const refused = (error: unknown): AppsAnswer | undefined => {
  if (
    error instanceof ConnectorRefusal ||
    error instanceof McpRefusal ||
    error instanceof VaultRefusal ||
    error instanceof SlackRefusal ||
    error instanceof SecretUnreadable
  )
    return { ok: false, status: 400, error: error.message };
  if (error instanceof SecretsUnavailable) return { ok: false, status: 503, error: error.message };
  return undefined;
};

/** Runs one request of a person's Settings screen, and answers with what the screen shows after it. */
export async function appsOperation(host: AppsHost, request: AppsRequest): Promise<AppsAnswer> {
  const { harness, context } = host;
  const done = async (): Promise<AppsAnswer> => ({ ok: true, view: await appsView(host) });
  const missing = (what: string): AppsAnswer => ({
    ok: false,
    status: 404,
    error: `No such ${what}`,
  });
  try {
    switch (request.op) {
      case "view":
        return done();
      case "add-connector":
        await addConnector(harness, host.secrets, { ...request.input, by: request.by }, context);
        return done();
      case "remove-connector":
        return (await removeConnector(harness, request.id, context)) ? done() : missing("app");
      case "add-mcp":
        await addMcpServer(
          harness,
          host.secrets,
          host.mcpPort(),
          { ...request.input, by: request.by },
          context,
          mcpComputer(host),
        );
        await syncMcp(host);
        return done();
      case "refresh-mcp":
        if ((await refreshMcpServer(harness, host.mcpPort(), request.id, context)) === undefined)
          return missing("MCP server");
        await syncMcp(host);
        return done();
      case "remove-mcp":
        if (!(await removeMcpServer(harness, request.id, context, mcpComputer(host))))
          return missing("MCP server");
        await syncMcp(host);
        return done();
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

const KINDS: readonly ConnectorKind[] = ["github", "slack", "http"];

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
 * A signed-in person managing the workspace's apps: `GET /apps` shows them; `POST /apps/connectors`,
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
  return answer.ok ? reply(answer.view, 200) : reply({ error: answer.error }, answer.status);
}

/** The path a person's Settings screen calls: `/api/apps` and below it. */
export const appsRoute = /^\/api\/apps(\/.*)?$/u;
