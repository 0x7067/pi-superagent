import type { ConnectorInput } from "./app-actions.ts";
import { noStoreJson as reply } from "./http-response.ts";
import { objectField } from "./record.ts";
import type { AppsAnswer, AppsRequest } from "./workspace-apps.ts";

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
    const off = objectField(input, "off");
    if (!Array.isArray(off) || off.some((name) => typeof name !== "string"))
      return { status: 400, error: "Name the tools that stay off" };
    return { op: "set-tools", app, off: off as string[] };
  }
  if (part === "accounts") {
    const fields = strings(input ?? {}, "token", "label", "account");
    if (fields === undefined)
      return { status: 400, error: "Sign an account in with its label, or its token" };
    const rest = {
      app,
      by,
      ...optional("label", fields.label),
      ...optional("account", fields.account),
    };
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
    const bot = objectField(input, "bot");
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
    if (objectField(input, "decline") === true)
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
