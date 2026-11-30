// The workspace's apps, the catalog, vault logins and Secure Forms.
//   GET | POST | DELETE /api/apps…  the workspace's apps, the catalog, vault logins and Secure Forms
//                                    (src/workspace-apps.ts), kept here in memory. s-form opens with one Secure Form for
//                                    conversation 1 asking for a Linear API key; answering it adds that app. s-apps opens
//                                    with Linear connected as two accounts, Notion disconnected and a command server.
//                                    A sign-in answers a provider's page and waits until /test/mode {"signIn": "finish"}
//                                    connects it (as ana@example.com), or {"signIn": "refuse"} drops it. For a
//                                    personal workspace, the mode also names its id in signInWorkspace.
import { connectorName, takenConnectorNames } from "../../../src/connector-title.ts";
import { json, mode, send, workspaceSockets, type Feature } from "../core.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

const appsReply = workspaceReplyFor("apps");

/** The workspace's apps as the Worker answers /api/apps, and the Secure Forms waiting; `s-form` opens with one. */
type FixtureForm = {
  readonly id: string;
  readonly kind: "login" | "secret";
  readonly conversationId: number;
  readonly label: string;
  readonly reason: string;
  readonly host: string;
  readonly askedAt: number;
};
type FixtureAccount = { id: string; label: string; who: string; status: string };
type FixtureApp = {
  id: string;
  name: string;
  title: string;
  catalog?: string;
  type: string;
  line: string;
  site: string;
  signIn: "oauth" | "token" | "none";
  many: boolean;
  tokenHint?: string;
  url?: string;
  command?: string;
  accounts: FixtureAccount[];
  tools: { name: string; description: string; on: boolean }[];
};
/** The catalog, as src/catalog.ts lists entries: GitHub and Slack take a token, the rest sign in with OAuth. */
const CATALOG = [
  {
    id: "github",
    title: "GitHub",
    line: "Repositories, issues and pull requests",
    category: "Engineering",
    featured: true,
    many: false,
    signIn: "token" as const,
    tokenHint: "Personal access token (ghp_…)",
  },
  {
    id: "slack",
    title: "Slack",
    line: "Read and post in your Slack",
    category: "Communication",
    featured: true,
    many: false,
    signIn: "token" as const,
    tokenHint: "Bot token (xoxb-…)",
  },
  {
    id: "linear",
    title: "Linear",
    line: "Issues, projects and cycles",
    category: "Engineering",
    featured: true,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "notion",
    title: "Notion",
    line: "Pages and databases",
    category: "Productivity",
    featured: true,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "sentry",
    title: "Sentry",
    line: "Errors and performance",
    category: "Engineering",
    featured: false,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "todoist",
    title: "Todoist",
    line: "Tasks and projects",
    category: "Productivity",
    featured: false,
    many: false,
    signIn: "oauth" as const,
  },
];
const MCP_TOOLS = [
  { name: "search", description: "Search everything", on: true },
  { name: "read", description: "Read one item", on: true },
];
/** An app as a catalog entry adds it: Needs auth until an account signs in. */
const fromCatalog = (id: string, entry: (typeof CATALOG)[number]): FixtureApp => ({
  id,
  name: entry.id,
  title: entry.title,
  catalog: entry.id,
  type: "catalog",
  line: entry.line,
  site: `https://${entry.id}.example`,
  signIn: entry.signIn,
  many: entry.many,
  ...(entry.signIn === "token" ? { tokenHint: entry.tokenHint } : {}),
  accounts: [],
  tools: entry.signIn === "oauth" ? MCP_TOOLS.map((tool) => ({ ...tool })) : [],
});
/** Grok Bot's statuses: Connected while an account works, Disconnected when all were refused, else Needs auth. */
const statusOf = (app: FixtureApp): string =>
  app.signIn === "none"
    ? "connected"
    : app.accounts.some((each) => each.status === "connected")
      ? "connected"
      : app.accounts.length > 0
        ? "disconnected"
        : "needs-auth";
/** The bots the Slack section offers, as src/slack.ts lists them: the main bot first. */
const SLACK_BOTS = [
  { id: 1, name: "Main" },
  { id: 2, name: "Research" },
];

/** The sheet's state as the Worker answers it: names and statuses, never a credential. */
const appsView = (apps: FixtureApps, signIn?: { id: string; url: string }) => ({
  ready: true,
  apps: apps.installed.map((app) => ({ ...app, status: statusOf(app) })),
  catalog: CATALOG.map((entry) => {
    const added = apps.installed.find((app) => app.catalog === entry.id)?.id;
    return {
      id: entry.id,
      title: entry.title,
      line: entry.line,
      category: entry.category,
      site: `https://${entry.id}.example`,
      featured: entry.featured,
      many: entry.many,
      signIn: entry.signIn,
      ...(added === undefined ? {} : { added }),
    };
  }),
  logins: apps.logins,
  forms: apps.forms,
  slack: {
    url: "https://agent.example/api/hooks/slack",
    configured: apps.slack.configured,
    replies: apps.installed.some(
      (app) => app.catalog === "slack" && app.accounts.some((each) => each.status === "connected"),
    ),
    bot: apps.slack.bot,
    bots: SLACK_BOTS,
  },
  ...(signIn === undefined ? {} : { signIn }),
});

/** The provider's page said yes (as ana@example.com) or no: the sign-in it held ends. */
export function endSignIn(outcome: "finish" | "refuse", workspace = "") {
  const apps = appsByWorkspace.get(workspace);
  if (apps === undefined) return;
  const pending = apps.signIn;
  apps.signIn = undefined;
  if (pending === undefined || outcome === "refuse") return;
  const app = apps.installed.find((each) => each.id === pending.app);
  if (app === undefined) return;
  const again = app.accounts.find((each) => each.id === pending.account);
  if (again !== undefined) again.status = "connected";
  else if (app.many || app.accounts.length === 0)
    app.accounts.push({
      id: `acc_${++apps.seq}`,
      label: pending.label,
      who: "ana@example.com",
      status: "connected",
    });
  else app.accounts[0] = { ...app.accounts[0]!, who: "ana@example.com", status: "connected" };
}

/** The Worker's /api/apps, from memory: adds, removes and answers a form as src/workspace-apps.ts does. */
async function appsAnswer(request: Request, path: string, workspace: string): Promise<Response> {
  const apps = workspaceApps(workspace);
  const [, , , collection, id, action] = path.split("/");
  const body = (request.method === "POST" ? await request.json().catch(() => ({})) : {}) as Record<
    string,
    unknown
  >;
  const text = (key: string): string =>
    typeof body[key] === "string" ? (body[key] as string) : "";
  const next = (prefix: string): string => `${prefix}_${++apps.seq}`;
  if (collection === undefined && request.method === "GET") return json(appsView(apps));
  if (collection === "slack" && id === undefined) {
    if (request.method === "DELETE") {
      apps.slack = { configured: false, bot: 1 };
      return json(appsView(apps));
    }
    if (typeof body.bot === "number") {
      if (!SLACK_BOTS.some((bot) => bot.id === body.bot))
        return json({ error: `No bot of this workspace has id ${body.bot}` }, 400);
      apps.slack.bot = body.bot;
    }
    if (typeof body.signingSecret === "string") {
      if (/\s/u.test(body.signingSecret.trim()) || body.signingSecret.trim() === "")
        return json(
          {
            error:
              "That is not a signing secret: copy it from your Slack app's Basic Information page",
          },
          400,
        );
      apps.slack.configured = true;
    }
    return json(appsView(apps));
  }
  if (collection === "logins" && request.method === "DELETE" && id !== undefined) {
    const index = apps.logins.findIndex((each) => each.id === id);
    if (index === -1) return json({ error: "No such login" }, 404);
    apps.logins.splice(index, 1);
    return json(appsView(apps));
  }
  const app = apps.installed.find((each) => each.id === collection);
  if (app !== undefined) {
    if (id === undefined && request.method === "DELETE") {
      apps.installed = apps.installed.filter((each) => each !== app);
      return json(appsView(apps));
    }
    if (id === "accounts" && action !== undefined && request.method === "DELETE") {
      app.accounts = app.accounts.filter((each) => each.id !== action);
      return json(appsView(apps));
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (id === "refresh") return json(appsView(apps));
    if (id === "tools") {
      const off = Array.isArray(body.off) ? (body.off as string[]) : [];
      for (const tool of app.tools) tool.on = !off.includes(tool.name);
      return json(appsView(apps));
    }
    if (id === "accounts") {
      if (text("token") !== "") {
        if (app.signIn !== "token")
          return json({ error: `${app.title} signs in with its provider, not a token` }, 400);
        const replaced = text("account") || (app.many ? "" : (app.accounts[0]?.id ?? ""));
        const account = {
          id: replaced || `acc_${++apps.seq}`,
          label: text("label"),
          who: app.catalog === "github" ? "octocat" : "",
          status: "connected",
        };
        const index = app.accounts.findIndex((each) => each.id === replaced);
        if (index === -1) app.accounts.push(account);
        else app.accounts[index] = account;
        return json(appsView(apps));
      }
      if (app.signIn !== "oauth")
        return json({ error: `${app.title} takes a token, not a sign-in` }, 400);
      apps.signIn = { app: app.id, account: text("account"), label: text("label") };
      const signIn = {
        id: `sgn_${++apps.seq}`,
        url: `https://auth.example/authorize?app=${app.name}`,
      };
      return json(appsView(apps, signIn));
    }
    return json({ error: "Not found" }, 404);
  }
  if (request.method === "DELETE") return json({ error: "No such app" }, 404);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (collection === "catalog" && id !== undefined) {
    const entry = CATALOG.find((each) => each.id === id);
    if (entry === undefined) return json({ error: `No catalog app is called ${id}` }, 404);
    if (apps.installed.some((each) => each.catalog === id))
      return json({ error: `${entry.title} is already added` }, 400);
    apps.installed.push(fromCatalog(`app_${String(++apps.seq).padStart(16, "0")}`, entry));
    return json(appsView(apps));
  }
  if (collection === "custom") {
    const name = text("name").trim();
    if (name === "")
      return json(
        { error: "Add a custom connector with a name and a Remote HTTPS server URL, or a command" },
        400,
      );
    const command = text("type") === "command";
    if (!command && !text("url").startsWith("https://"))
      return json({ error: `"${text("url")}" is not a full https:// URL of an MCP server` }, 400);
    const args = Array.isArray(body.arguments) ? (body.arguments as string[]) : [];
    // A server that answers 401 signs in with OAuth (Needs auth); one with a header, or a command, lists its tools.
    const headers = Array.isArray(body.headers) ? body.headers : [];
    const oauth = !command && headers.length === 0;
    apps.installed.push({
      id: `app_${String(++apps.seq).padStart(16, "0")}`,
      name: connectorName(name, takenConnectorNames(apps.installed, CATALOG)),
      title: name,
      type: command ? "command" : "remote",
      line: "",
      site: "",
      signIn: oauth ? "oauth" : "none",
      many: oauth,
      ...(command
        ? { command: [text("command"), ...args].join(" "), url: "http://localhost:8700/mcp" }
        : { url: text("url") }),
      accounts: [],
      tools: MCP_TOOLS.map((tool) => ({ ...tool })),
    });
    return json(appsView(apps));
  }
  if (collection === "logins") {
    apps.logins.push({
      id: next("login"),
      site: text("site"),
      username: text("username"),
      totp: text("totp") !== "",
    });
    return json(appsView(apps));
  }
  if (collection === "forms" && id !== undefined) {
    const form = apps.forms.find((each) => each.id === id);
    if (form === undefined) return json({ error: "No form waits under that id" }, 400);
    if (body.decline !== true) {
      if (form.kind === "secret")
        apps.installed.push({
          id: `app_${String(++apps.seq).padStart(16, "0")}`,
          name: connectorName(form.label, takenConnectorNames(apps.installed, CATALOG)),
          title: form.label,
          type: "api",
          line: form.host,
          site: "",
          signIn: "token",
          many: false,
          accounts: [{ id: `acc_${++apps.seq}`, label: "", who: "", status: "connected" }],
          tools: [],
        });
      else
        apps.logins.push({
          id: next("login"),
          site: form.host,
          username: text("username"),
          totp: false,
        });
    }
    apps.forms = apps.forms.filter((each) => each.id !== id);
    for (const socket of workspaceSockets(workspace, mode.scenario))
      send(socket, { type: "session.forms", forms: apps.forms });
    return json(appsView(apps));
  }
  return json({ error: "Not found" }, 404);
}

type FixtureApps = {
  seq: number;
  installed: FixtureApp[];
  logins: { id: string; site: string; username: string; totp: boolean }[];
  forms: FixtureForm[];
  /** Slack (src/slack.ts): whether a signing secret is kept, and the bot that answers. */
  slack: { configured: boolean; bot: number };
  /** The sign-in a provider's page holds open: the app, the account it signs in again, and the new label. */
  signIn?: { app: string; account: string; label: string };
};
const appsByWorkspace = new Map<string, FixtureApps>();

function newApps(): FixtureApps {
  const installed: FixtureApp[] =
    mode.scenario === "s-apps"
      ? [
          {
            ...fromCatalog("app_00000000000000a1", CATALOG[2]!),
            accounts: [
              { id: "acc_work", label: "work", who: "ana@work.example", status: "connected" },
              { id: "acc_home", label: "home", who: "ana@example.com", status: "connected" },
            ],
          },
          {
            ...fromCatalog("app_00000000000000a2", CATALOG[3]!),
            accounts: [
              { id: "acc_notion", label: "", who: "ana@example.com", status: "disconnected" },
            ],
          },
          {
            id: "app_00000000000000a3",
            name: "everything",
            title: "everything",
            type: "command",
            line: "",
            site: "",
            signIn: "none",
            many: false,
            command: "npx -y @modelcontextprotocol/server-everything",
            url: "http://localhost:8700/mcp",
            accounts: [],
            tools: MCP_TOOLS.map((tool) => ({ ...tool })),
          },
        ]
      : [];
  const forms: FixtureForm[] =
    mode.scenario === "s-form" || mode.scenario === "s-question"
      ? [
          {
            id: "form_7",
            kind: "secret",
            conversationId: 1,
            label: "Linear API key",
            reason: "To file the issue you asked for",
            host: "api.linear.app",
            askedAt: 1_700_000_000_000,
          },
        ]
      : [];
  return { seq: 0, installed, logins: [], forms, slack: { configured: false, bot: 1 } };
}

function workspaceApps(workspace: string): FixtureApps {
  let apps = appsByWorkspace.get(workspace);
  if (apps === undefined) {
    apps = newApps();
    appsByWorkspace.set(workspace, apps);
  }
  return apps;
}

export const appsFeature: Feature = {
  select() {
    appsByWorkspace.clear();
  },
  workspaceDeleted(workspace) {
    appsByWorkspace.delete(workspace);
  },
  snapshot: (socket) => {
    const { forms } = workspaceApps(socket.data.workspace);
    return forms.length === 0 ? {} : { forms };
  },
  api: [
    (request, { path: apiPath, workspace }) => {
      if (apiPath !== "/api/apps" && !apiPath.startsWith("/api/apps/")) return undefined;
      const answer = appsAnswer(request, apiPath, workspace ?? "");
      return workspace === undefined ? answer : appsReply(workspace, request.method, answer);
    },
  ],
};
