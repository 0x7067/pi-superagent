// Connect apps and the Vault: the workspace's apps, their sign-ins, custom connectors and Secure Forms.
import type { Result, Sources } from "../app.contract.d.ts";
import { MAX_CONNECTOR_TITLE_CHARACTERS } from "../shared/connector-title.ts";
import { authorized, blankless, objectOf, origin, recordsOf, scopeApi } from "./http.ts";
import { textOf } from "../shared/record.ts";

/** The workspace's apps as Connect apps lists them (src/workspace-apps.ts): names and statuses, never a credential. */
type AppsView = Result<"readApps">;

const emptyApps = (scope: string, error: string): AppsView => ({
  scope,
  ok: false,
  error,
  ready: true,
  installed: [],
  catalog: [],
  logins: [],
  signInUrl: "",
  slackUrl: "",
  slackConfigured: false,
  slackReplies: false,
  slackBot: "",
  slackBots: [],
});

const appsOf = (scope: string, body: unknown): AppsView => {
  const record = objectOf(body);
  const slack = objectOf(record.slack);
  return {
    scope,
    ok: true,
    error: "",
    ready: record.ready !== false,
    installed: recordsOf(record.apps).map((each) => ({
      id: textOf(each.id),
      name: textOf(each.name),
      title: textOf(each.title),
      catalog: textOf(each.catalog),
      type: textOf(each.type),
      line: textOf(each.line),
      site: textOf(each.site),
      status: textOf(each.status),
      signIn: textOf(each.signIn),
      many: each.many === true,
      tokenHint: textOf(each.tokenHint),
      url: textOf(each.url),
      command: textOf(each.command),
      accounts: recordsOf(each.accounts).map((account) => ({
        id: textOf(account.id),
        label: textOf(account.label),
        who: textOf(account.who),
        status: textOf(account.status),
      })),
      tools: recordsOf(each.tools).map((tool) => ({
        name: textOf(tool.name),
        description: textOf(tool.description),
        on: tool.on !== false,
      })),
    })),
    catalog: recordsOf(record.catalog).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.title),
      line: textOf(each.line),
      category: textOf(each.category),
      featured: each.featured === true,
      many: each.many === true,
      signIn: textOf(each.signIn),
      added: textOf(each.added),
    })),
    logins: recordsOf(record.logins).map((each) => ({
      id: textOf(each.id),
      title: textOf(each.site),
      detail: `${textOf(each.username)}${each.totp === true ? " · one-time code" : ""}`,
    })),
    signInUrl: textOf(objectOf(record.signIn).url),
    // Slack (src/slack.ts): the events URL, whether it is set up, and the bot that answers, by id as text.
    slackUrl: textOf(slack.url),
    slackConfigured: slack.configured === true,
    slackReplies: slack.replies === true,
    slackBot: typeof slack.bot === "number" ? String(slack.bot) : "",
    slackBots: recordsOf(slack.bots).map((each) => ({
      id: typeof each.id === "number" ? String(each.id) : "",
      title: textOf(each.name),
      detail: "",
    })),
  };
};

type AppsBody = Record<
  string,
  string | number | boolean | undefined | readonly string[] | readonly Record<string, string>[]
>;

/** One call of the apps API, answered with the sheet's new state or the Worker's refusal in its own words. */
const appsCall = async (
  token: string,
  scope: string,
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: AppsBody },
): Promise<AppsView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/apps${path}`, {
      method: init.method,
      headers: {
        ...authorized(token),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = textOf(objectOf(body).error);
      return emptyApps(scope, error || "The Worker refused that.");
    }
    return appsOf(scope, body);
  } catch {
    return emptyApps(scope, "Could not reach the session.");
  }
};

/**
 * A sign-in opens the provider's page in a new tab. The tab opens while the press is still the browser's user
 * activation, before the Worker answers, and goes to the provider's page once it does; a host that opens no tab (or a
 * blocker) leaves the sheet's **Reopen** link.
 */
const signInTab = (): { go(url: string): void; close(): void } => {
  type Tab = { location: { href: string }; opener: unknown; close(): void };
  const open = (globalThis as { open?: (url: string, target: string) => Tab | null }).open;
  const tab = typeof open === "function" ? open.call(globalThis, "about:blank", "_blank") : null;
  if (tab !== null) tab.opener = null;
  return {
    go: (url) => {
      if (tab !== null) tab.location.href = url;
    },
    close: () => tab?.close(),
  };
};

const signIn = async (
  token: string,
  scope: string,
  app: string,
  account: string,
  label: string,
): Promise<AppsView> => {
  const tab = signInTab();
  const answer = await appsCall(token, scope, `/${encodeURIComponent(app)}/accounts`, {
    method: "POST",
    body: { account: blankless(account), label: blankless(label) },
  });
  if (answer.ok && answer.signInUrl !== "") tab.go(answer.signInUrl);
  else tab.close();
  return answer;
};

/**
 * A change the sheet asks for: `what` names it, `first` the app (or a catalog entry, a login's site, a Slack bot) and
 * `second` an account; `secret` carries a token, a password or Slack's signing secret, and `extra` a label, a
 * one-time code seed or the tools left off, one per line.
 */
const changeApps = (
  token: string,
  scope: string,
  what: string,
  first: string,
  second: string,
  secret: string,
  extra: string,
): Promise<AppsView> => {
  const app = `/${encodeURIComponent(first)}`;
  switch (what) {
    case "install":
      return appsCall(token, scope, `/catalog/${encodeURIComponent(first)}`, {
        method: "POST",
      });
    case "sign-in":
      return signIn(token, scope, first, second, extra);
    case "save-token":
      return appsCall(token, scope, `${app}/accounts`, {
        method: "POST",
        body: { token: secret, account: blankless(second), label: blankless(extra) },
      });
    case "remove-account":
      return appsCall(token, scope, `${app}/accounts/${encodeURIComponent(second)}`, {
        method: "DELETE",
      });
    case "remove-app":
      return appsCall(token, scope, app, { method: "DELETE" });
    case "refresh-app":
      return appsCall(token, scope, `${app}/refresh`, { method: "POST" });
    case "set-tools":
      return appsCall(token, scope, `${app}/tools`, {
        method: "POST",
        body: { off: extra.split("\n").filter((name) => name !== "") },
      });
    case "login":
      return appsCall(token, scope, "/logins", {
        method: "POST",
        body: { site: first, username: second, password: secret, totp: blankless(extra) },
      });
    case "slack-secret":
      return appsCall(token, scope, "/slack", {
        method: "POST",
        body: { signingSecret: secret },
      });
    case "slack-bot":
      return appsCall(token, scope, "/slack", { method: "POST", body: { bot: Number(first) } });
    case "remove-slack":
      return appsCall(token, scope, "/slack", { method: "DELETE" });
    case "remove-login":
      return appsCall(token, scope, `/logins/${encodeURIComponent(first)}`, {
        method: "DELETE",
      });
    default:
      return Promise.resolve(emptyApps(scope, `Nothing to do as ${what}.`));
  }
};

/** Splits a command's arguments as a shell would for plain words and quoted strings. */
const argumentsOf = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? "",
  );

/** **Add a custom connector**: a Remote HTTPS server (with one optional header and OAuth client) or a command. */
const addCustom = (
  token: string,
  scope: string,
  name: string,
  type: string,
  url: string,
  headerName: string,
  headerValue: string,
  clientId: string,
  clientSecret: string,
  command: string,
  args: string,
): Promise<AppsView> =>
  appsCall(token, scope, "/custom", {
    method: "POST",
    body:
      type === "command"
        ? { name: name.trim(), type, command: command.trim(), arguments: argumentsOf(args) }
        : {
            name: name.trim(),
            type: "remote",
            url: url.trim(),
            headers:
              headerName.trim() === "" ? [] : [{ name: headerName.trim(), value: headerValue }],
            clientId: blankless(clientId),
            clientSecret: blankless(clientSecret),
          },
  });

/** A Secure Form's answer: a login's fields, a key, or a refusal. It goes over HTTPS, never into the chat. */
const answerForm = (
  token: string,
  scope: string,
  id: string,
  kind: string,
  first: string,
  second: string,
  third: string,
): Promise<AppsView> =>
  appsCall(token, scope, `/forms/${encodeURIComponent(id)}`, {
    method: "POST",
    body:
      kind === "decline"
        ? { decline: true }
        : kind === "login"
          ? { username: first, password: second, totp: blankless(third) }
          : { value: second },
  });

export const appsSources = {
  readConnectorTitleLimit: () => MAX_CONNECTOR_TITLE_CHARACTERS,
  readApps: ([token, scope]) => appsCall(token, scope, "", { method: "GET" }),
  changeApps: ([token, scope, what, first, second, secret, extra]) =>
    changeApps(token, scope, what, first, second, secret, extra),
  addCustom: ([
    token,
    scope,
    name,
    type,
    url,
    headerName,
    headerValue,
    clientId,
    clientSecret,
    command,
    args,
  ]) =>
    addCustom(
      token,
      scope,
      name,
      type,
      url,
      headerName,
      headerValue,
      clientId,
      clientSecret,
      command,
      args,
    ),
  answerForm: ([token, scope, id, kind, first, second, third]) =>
    answerForm(token, scope, id, kind, first, second, third),
} satisfies Partial<Sources>;
