import type { Context } from "@earendil-works/chord/context";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  defineSignal,
  type Harness,
  section,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { addConnector } from "./app-actions.ts";
import { ConnectorRefusal, connectorHost } from "./connectors.ts";
import { recordId, type SecretBox } from "./secrets.ts";

/**
 * The workspace's vault: logins a bot signs in with on a site, without ever seeing them, as Grok Bot's Vault does ("A
 * Bot never sees a saved password", and "Logins from Vault and values from a Secure Form are filled in without the Bot
 * seeing them", https://docs.x.ai/grok-bot/vault#how-a-bot-uses-vault).
 *
 * A login is a site, a username, a password and an optional TOTP seed; the password and the seed are sealed at rest
 * ({@link SecretBox}). A bot asks for a login to be filled with `use_login(site)`, which answers only whether it was:
 * the host opens the login and types it into the page over the browser's DevTools protocol ({@link fillLogin}).
 *
 * A Secure Form is how a bot asks the person for what the vault lacks ("When a page needs something only you should
 * provide, the Bot shows a Secure Form", https://docs.x.ai/grok-bot/vault#secure-forms, and for an API key "the
 * secure secret card", #api-keys-and-other-secrets). `request_secret` parks the bot's call; the app renders the form;
 * the person's answer goes over HTTP straight to the vault (a login) or to a connector (an API key for a host), and the
 * call wakes with only the fact that it was saved. The value is never in a transcript, a prompt or a tool result.
 */

/** One saved login. */
export type VaultLogin = {
  readonly id: string;
  /** The site's host name: `github.com`. A page on it or on one of its subdomains takes the login. */
  readonly site: string;
  /** Shown to the person, never to a bot. */
  readonly username: string;
  /** `{ password, totp? }`, sealed for this record (`login:<id>`). */
  readonly secret: string;
  readonly totp: boolean;
  readonly by: string;
  readonly at: number;
};

/** A login as the person's list shows it. */
export type VaultLoginSummary = Omit<VaultLogin, "secret">;

/** A form a bot asked the person to fill, waiting for them. */
export type SecureForm = {
  readonly id: string;
  /** A login for a site, or an API key for a host's requests. */
  readonly kind: "login" | "secret";
  readonly conversationId: number;
  /** The parked `request_secret` call, which the answer wakes. */
  readonly taskId: number;
  /** What is asked for, in the bot's words: "Linear API key". */
  readonly label: string;
  /** Why, in the bot's words, shown on the form. */
  readonly reason: string;
  /** The login's site, or the host the key signs. */
  readonly host: string;
  /** A key's header and prefix (`Authorization`, `Bearer `). */
  readonly header?: string;
  readonly prefix?: string;
  readonly askedAt: number;
};

/** The vault of the workspace: every bot shares it. */
export const Vault = defineDoc<{ logins: VaultLogin[]; forms: SecureForm[] }>({
  kind: "app.vault",
  version: 1,
  scope: "session",
  initial: () => ({ logins: [], forms: [] }),
  checkpointWhen: () => false,
});

export const VAULT_KIND = "app.vault";

/** How a form's answer reaches the parked call: whether it was saved, and what it became. */
export const SecureFormAnswered = defineSignal({
  name: "app.secure-form",
  version: 1,
  schema: obj({ outcome: oneOf(["saved", "declined", "dismissed"]), id: opt(str()) }),
});

export const USE_LOGIN_TOOL_NAME = "use_login";
export const REQUEST_SECRET_TOOL_NAME = "request_secret";

export const MAX_LOGINS = 200;
/** How many forms may wait at once: a person answers them, so a few. */
export const MAX_OPEN_FORMS = 10;
/** How long a form waits for its person. */
export const FORM_WAIT_MS = 24 * 60 * 60 * 1000;
const MAX_FIELD_CHARACTERS = 1_024;

/** Why a vault change was refused, in words a person reads. */
export class VaultRefusal extends Error {}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** A site as the vault keys it: the host of a URL or a bare host name. */
export function vaultSite(input: string): string {
  const raw = input.trim();
  let host = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch {
      throw new VaultRefusal(`"${input}" is not a site such as github.com`);
    }
  }
  try {
    return connectorHost(host.replace(/^www\./iu, ""));
  } catch (error) {
    throw new VaultRefusal(error instanceof Error ? error.message : String(error));
  }
}

/** Whether a page on `host` takes a login for `site`: the site itself or one of its subdomains. */
export const siteMatches = (site: string, host: string): boolean => {
  const page = host.toLowerCase();
  return page === site || page.endsWith(`.${site}`);
};

/** The login for a page's host: the most specific site that matches it. */
export function loginFor(logins: readonly VaultLogin[], host: string): VaultLogin | undefined {
  return logins
    .filter((login) => siteMatches(login.site, host))
    .sort((left, right) => right.site.length - left.site.length)[0];
}

// RFC 4648 base32, the alphabet TOTP seeds are written in.
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32(seed: string): Uint8Array {
  const clean = seed.toUpperCase().replace(/[\s=-]/gu, "");
  if (clean === "" || [...clean].some((char) => !BASE32.includes(char)))
    throw new VaultRefusal(
      "A one-time code seed is the base32 text a site shows beside its QR code",
    );
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    buffer = (buffer << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

/** The TOTP code of `seed` at `now` (RFC 6238: HMAC-SHA-1, 30-second steps, 6 digits). */
export async function totpCode(seed: string, now: number, digits = 6): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    base32(seed),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const counter = new DataView(new ArrayBuffer(8));
  const step = Math.floor(now / 1000 / 30);
  counter.setUint32(0, Math.floor(step / 2 ** 32));
  counter.setUint32(4, step >>> 0);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The secret part of a login, as it is sealed. */
type LoginSecret = { readonly password: string; readonly totp?: string };

const text = (value: string | undefined, name: string, limit = MAX_FIELD_CHARACTERS): string => {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length > limit) throw new VaultRefusal(`${name} is ${limit} characters at most`);
  return trimmed;
};

/** What a person gives to save a login. */
export type LoginInput = {
  readonly site: string;
  readonly username: string;
  readonly password: string;
  readonly totp?: string;
  readonly by: string;
};

/** Saves a login: one per site and username, so saving again replaces it. */
export async function saveLogin(
  harness: Pick<Harness, "commit">,
  box: SecretBox,
  input: LoginInput,
  context: Context,
): Promise<VaultLoginSummary> {
  const site = vaultSite(input.site);
  const username = text(input.username, "A username");
  if (input.password === "") throw new VaultRefusal("A login needs its password");
  if (input.password.length > MAX_FIELD_CHARACTERS)
    throw new VaultRefusal(`A password is ${MAX_FIELD_CHARACTERS} characters at most`);
  const seed = text(input.totp, "A one-time code seed", 256);
  // A seed that cannot make a code is refused now, not at the first sign-in that needs it.
  if (seed !== "") await totpCode(seed, 0);
  const id = recordId("login");
  const secret: LoginSecret = { password: input.password, ...(seed === "" ? {} : { totp: seed }) };
  const login: VaultLogin = {
    id,
    site,
    username,
    secret: await box.seal(`login:${id}`, JSON.stringify(secret)),
    totp: seed !== "",
    by: input.by,
    at: Date.now(),
  };
  await harness.commit(async (tx) => {
    const vault = await tx.doc(Vault);
    const same = vault.logins.findIndex(
      (other) => other.site === site && other.username === username,
    );
    if (same !== -1) vault.logins.splice(same, 1);
    else if (vault.logins.length >= MAX_LOGINS)
      throw new VaultRefusal(`The vault already holds ${MAX_LOGINS} logins; remove one first`);
    vault.logins.push(login);
  }, context);
  const { secret: _sealed, ...summary } = login;
  return summary;
}

export async function removeLogin(
  harness: Pick<Harness, "commit">,
  id: string,
  context: Context,
): Promise<boolean> {
  return harness.commit(async (tx) => {
    const vault = await tx.doc(Vault);
    const index = vault.logins.findIndex((login) => login.id === id);
    if (index === -1) return false;
    vault.logins.splice(index, 1);
    return true;
  }, context);
}

/** What the person's vault screen shows: the logins without secrets, and the forms waiting for them. */
export async function vaultView(
  reader: Pick<Harness, "snapshot">,
  context: Context,
): Promise<{ logins: VaultLoginSummary[]; forms: SecureForm[] }> {
  const vault = await reader.snapshot(Vault, context);
  return {
    logins: (vault?.logins ?? []).map(({ secret: _secret, ...summary }) => summary),
    forms: [...(vault?.forms ?? [])],
  };
}

/**
 * One DevTools protocol session with a page of the workspace's browser: what the browser computer hands the host
 * (a `Target.attachToTarget` session, or a page's own WebSocket). Only host code holds one.
 */
export interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** The workspace's browser as the vault needs it: the page of the asking bot's screen, for one use. */
export interface LoginBrowser {
  withPage<T>(use: (cdp: CdpSession) => Promise<T>): Promise<T>;
}

export type FillOutcome =
  | { readonly kind: "filled"; readonly fields: readonly ("username" | "password" | "code")[] }
  /** The page is not on the login's site: nothing is typed into another site's page. */
  | { readonly kind: "not-on-site"; readonly host: string }
  | { readonly kind: "no-form" };

/**
 * The script that writes one field of a sign-in form, run in the page by one `Runtime.evaluate`. It checks the page's
 * own location in the same call that writes the value, so a page that navigated since the last field (a redirect, a
 * script) gets nothing: the check and the write cannot be split by a navigation. A page on a host other than the
 * login's site ({@link siteMatches}) answers `{ off: host }`; otherwise it finds the field, sets its value through the
 * input's native value setter, as a framework's controlled input expects, fires `input` and `change`, and answers
 * whether it found one. It is a function of its argument alone, so the value lives in no page-visible global, and the
 * DevTools message carrying it goes to the browser over stdin (`browser cdp`), never into a log or a command line.
 */
const FILL_SCRIPT = `({ site, field, value }) => {
  const host = location.hostname.toLowerCase();
  if (host !== site && !host.endsWith("." + site)) return { off: host || location.href };
  const usable = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && !el.disabled && !el.readOnly;
  };
  const inputs = [...document.querySelectorAll("input")].filter(usable);
  const words = (el) => [el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" ");
  const password = inputs.find((el) => el.type === "password");
  const pick = {
    username: () =>
      inputs.find((el) => el.autocomplete === "username") ??
      inputs.find((el) => el.type === "email") ??
      (password === undefined
        ? inputs.find((el) => /user|login|email/i.test(words(el)))
        : inputs
            .slice(0, inputs.indexOf(password))
            .reverse()
            .find((el) => ["text", "email", "tel"].includes(el.type))),
    password: () => password,
    code: () =>
      inputs.find((el) => el.autocomplete === "one-time-code") ??
      inputs.find((el) => el.type !== "password" && /otp|totp|2fa|mfa|one.?time|verification|code/i.test(words(el))),
  };
  const el = pick[field]();
  if (el === undefined) return { filled: false };
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { filled: true };
}`;

/**
 * Writes one field in the page, if the page is still on `site`: what the page answered. `silent` keeps an exception in
 * the page from reaching its console; the result is read by value and holds no secret.
 */
async function fillField(
  cdp: CdpSession,
  site: string,
  name: "username" | "password" | "code",
  value: string,
): Promise<{ readonly off: string } | { readonly filled: boolean }> {
  // `site` first: the argument is a JSON object literal whose shape the tests read back.
  const argument = JSON.stringify({ site, field: name, value });
  const answer = field(
    field(
      await cdp.send("Runtime.evaluate", {
        expression: `(${FILL_SCRIPT})(${argument})`,
        returnByValue: true,
        silent: true,
      }),
      "result",
    ),
    "value",
  );
  const off = field(answer, "off");
  if (typeof off === "string") return { off };
  return { filled: field(answer, "filled") === true };
}

/**
 * Fills a login into the page `cdp` reaches: the username, the password and, with a seed, the one-time code, each
 * field the page shows. Each field is written by one call that first checks the page is on the login's site, so a page
 * on another site gets nothing, even one the page moved to between two fields. Submitting is the bot's own click, so
 * the bot sees the page it signs in on.
 */
export async function fillLogin(
  cdp: CdpSession,
  login: { readonly site: string; readonly username: string } & LoginSecret,
  now: number,
): Promise<FillOutcome> {
  const values: Record<"username" | "password" | "code", string | undefined> = {
    username: login.username === "" ? undefined : login.username,
    password: login.password,
    code: login.totp === undefined ? undefined : await totpCode(login.totp, now),
  };
  const filled: ("username" | "password" | "code")[] = [];
  for (const name of ["username", "password", "code"] as const) {
    const value = values[name];
    if (value === undefined) continue;
    const answer = await fillField(cdp, login.site, name, value);
    if ("off" in answer) return { kind: "not-on-site", host: answer.off };
    if (answer.filled) filled.push(name);
  }
  return filled.length === 0 ? { kind: "no-form" } : { kind: "filled", fields: filled };
}

/** Fills the login saved for `site` into the browser's page. The host's half of `use_login`. */
export async function useLogin(
  reader: Pick<Harness, "snapshot">,
  box: SecretBox,
  browser: LoginBrowser,
  site: string,
  now: number,
  context: Context,
): Promise<FillOutcome | { readonly kind: "no-login" }> {
  const login = loginFor((await reader.snapshot(Vault, context))?.logins ?? [], vaultSite(site));
  if (login === undefined) return { kind: "no-login" };
  const secret = JSON.parse(await box.open(`login:${login.id}`, login.secret)) as LoginSecret;
  return browser.withPage((cdp) =>
    fillLogin(
      cdp,
      {
        site: login.site,
        username: login.username,
        password: secret.password,
        ...(secret.totp === undefined ? {} : { totp: secret.totp }),
      },
      now,
    ),
  );
}

/** What the vault's tools need from the session. */
export type VaultToolsConfig = {
  readonly box: () => SecretBox;
  /** The workspace's browser, on the screen of the bot `bot`; absent while the workspace has none. */
  readonly browser?: (bot: number) => LoginBrowser | undefined;
};

const answer = (line: string, isError = false) => ({
  output: [{ type: "text" as const, text: line }],
  details: null,
  ...(isError ? { isError: true } : {}),
});

/** `use_login(site)`: fill the saved login, answering only "filled" or "no login for that site". */
export function createUseLoginTool(config: VaultToolsConfig): ToolRegistration {
  return {
    name: USE_LOGIN_TOOL_NAME,
    description:
      "Sign in on a site in the workspace's browser with the login the person saved in the vault, without seeing " +
      "it: open the site's sign-in page first, then call this with the site (such as github.com). The Worker types " +
      "the username, the password and, when the login has one, the one-time code into the fields the page shows, " +
      'and answers only "filled" or "no login for that site". Then submit the form yourself. Without a saved ' +
      "login, ask the person with request_secret (kind login); never ask for a password in the chat.",
    parameters: obj({
      site: str({ minLength: 3, maxLength: 253, description: "The site, such as github.com" }),
    }),
    execute: async ({ site }: { site: string }, api, context) => {
      const browser = config.browser?.(Number(api.conversationId));
      if (browser === undefined)
        return answer("This workspace has no browser yet, so no login can be filled.", true);
      const outcome = await useLogin(api, config.box(), browser, site, api.now(), context);
      if (outcome.kind === "no-login") return answer("no login for that site");
      if (outcome.kind === "filled") return answer("filled");
      if (outcome.kind === "not-on-site")
        return answer(
          `Nothing filled: the browser's page is on ${outcome.host}, not ${vaultSite(site)}. Open the site's sign-in page first.`,
          true,
        );
      return answer("Nothing filled: the page shows no sign-in field.", true);
    },
  };
}

/** The checkpoint of a parked `request_secret`: the form it opened. */
type FormCheckpoint = { readonly form: string };

const formId = (taskId: TaskId): string => `form_${taskId}`;

/** `request_secret`: a Secure Form the app renders; the call waits for the person and learns only that it was saved. */
export function createRequestSecretTool(): ToolRegistration<object, null, FormCheckpoint> {
  return {
    name: REQUEST_SECRET_TOOL_NAME,
    // Only the model calls it, never a script: it parks on a Secure Form, which a script cannot wait for.
    callers: ["model"],
    description:
      "Ask the person for a secret through a Secure Form in the app, never in the chat: a login for a site (kind " +
      "login), or an API key or token for a host's API (kind secret). The person types it into a masked form; it goes " +
      "straight to the vault, or becomes a connected app that signs requests to that host, and you never see it. The " +
      "call waits until they answer, for up to a day, and says only whether it was saved. Use it when a sign-in page " +
      "needs a login the vault lacks (then call use_login), or an API needs a key no connected app has.",
    parameters: obj({
      kind: oneOf(["login", "secret"], {
        description: "login: a site's username and password; secret: an API key or token",
      }),
      host: str({
        minLength: 3,
        maxLength: 253,
        description:
          "The site the login is for, or the API host the key signs, such as api.linear.app",
      }),
      label: str({
        minLength: 1,
        maxLength: 80,
        description: "What you ask for, as the form names it: 'Linear API key'",
      }),
      reason: str({
        minLength: 1,
        maxLength: 300,
        description: "Why you need it, in one sentence the person reads on the form",
      }),
      header: opt(
        str({
          maxLength: 64,
          description: "kind secret: the header the key goes in; Authorization by default",
        }),
      ),
      prefix: opt(
        str({
          maxLength: 40,
          description:
            "kind secret: what precedes the key in the header; 'Bearer ' for Authorization",
        }),
      ),
    }),
    replay: "safe",
    execute: async (
      args: {
        kind: "login" | "secret";
        host: string;
        label: string;
        reason: string;
        header?: string;
        prefix?: string;
      },
      api,
      context,
    ) => {
      const id = formId(api.taskId);
      if (api.wake !== undefined) {
        const state = await api.readSignal(SecureFormAnswered, "answer", context);
        // However the wait ended, the form no longer waits for anyone.
        await api.commit(async (tx) => {
          const vault = await tx.doc(Vault);
          const index = vault.forms.findIndex((form) => form.id === id);
          if (index !== -1) vault.forms.splice(index, 1);
        }, context);
        if (state === undefined || "expired" in state)
          return answer(
            "Nobody filled the form within a day. Ask again only if it is still needed.",
            true,
          );
        if (state.value.outcome === "declined")
          return answer(`The person declined to give ${args.label}.`, true);
        if (state.value.outcome === "dismissed")
          return answer(
            `The person wrote a new message instead of filling in the form for ${args.label}. Read it.`,
            true,
          );
        return answer(
          args.kind === "login"
            ? `The person saved a login for ${args.host} in the vault. Call use_login with that site on its sign-in page; you never see it.`
            : `The person saved ${args.label}: requests to ${args.host} through http_request are signed with it now. You never see it.`,
        );
      }
      const host = args.kind === "login" ? vaultSite(args.host) : connectorHost(args.host);
      await api.commit(async (tx) => {
        const vault = await tx.doc(Vault);
        if (vault.forms.some((form) => form.id === id)) return;
        if (vault.forms.length >= MAX_OPEN_FORMS)
          throw new Error(
            `${MAX_OPEN_FORMS} forms already wait for the person; wait for them to answer before asking for more`,
          );
        vault.forms.push({
          id,
          kind: args.kind,
          conversationId: api.conversationId,
          taskId: api.taskId,
          label: args.label.trim(),
          reason: args.reason.trim(),
          host,
          ...(args.kind === "secret" && args.header !== undefined ? { header: args.header } : {}),
          ...(args.kind === "secret" && args.prefix !== undefined ? { prefix: args.prefix } : {}),
          askedAt: api.now(),
        });
      }, context);
      return {
        sleep: {
          checkpoint: { form: id },
          signals: [SecureFormAnswered.key("answer")],
          until: api.now() + FORM_WAIT_MS,
        },
      };
    },
    // A call stopped while it waits takes its form away: nobody is waiting for the answer any more.
    cancel: async (_args, api, context) => {
      const id = api.checkpoint?.form ?? formId(api.taskId);
      await api.commit(async (tx) => {
        const vault = await tx.doc(Vault);
        const index = vault.forms.findIndex((form) => form.id === id);
        if (index !== -1) vault.forms.splice(index, 1);
      }, context);
    },
  };
}

/**
 * The person sent a new message in a conversation instead of filling in its forms: each form waiting there closes, and
 * its call returns, so the run goes on to read the message instead of waiting a day behind a form nobody fills in. The
 * call's own wake removes the form.
 */
export async function dismissForms(
  harness: Pick<Harness, "signal" | "snapshot">,
  conversationId: ConversationId,
  context: Context,
): Promise<number> {
  const forms = (await harness.snapshot(Vault, context))?.forms ?? [];
  let closed = 0;
  for (const form of forms) {
    if (form.conversationId !== conversationId) continue;
    const result = await harness.signal(
      form.taskId as TaskId,
      SecureFormAnswered,
      "answer",
      { outcome: "dismissed" },
      context,
    );
    if (result === "delivered") closed += 1;
  }
  return closed;
}

/** What the person answers a form with: the login, the key, or a refusal. */
export type FormAnswer =
  | { readonly decline: true }
  | { readonly username: string; readonly password: string; readonly totp?: string }
  | { readonly value: string };

/**
 * The person's answer to a form: saved to the vault (a login) or as a connector (a key), and the waiting call woken
 * with the fact alone. The value arrives over HTTPS from the app and goes nowhere else.
 */
export async function answerForm(
  harness: Pick<Harness, "commit" | "snapshot">,
  box: SecretBox,
  input: { readonly id: string; readonly answer: FormAnswer; readonly by: string },
  context: Context,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const form = (await harness.snapshot(Vault, context))?.forms.find((each) => each.id === input.id);
  if (form === undefined) return { ok: false, error: "No form waits under that id" };
  let saved: string | undefined;
  try {
    if ("decline" in input.answer) saved = undefined;
    else if (form.kind === "login") {
      if (!("password" in input.answer))
        return { ok: false, error: "A login form takes a username and a password" };
      saved = (
        await saveLogin(
          harness,
          box,
          {
            site: form.host,
            username: input.answer.username,
            password: input.answer.password,
            ...(input.answer.totp === undefined ? {} : { totp: input.answer.totp }),
            by: input.by,
          },
          context,
        )
      ).id;
    } else {
      if (!("value" in input.answer)) return { ok: false, error: "This form takes one value" };
      saved = (
        await addConnector(
          harness,
          box,
          {
            kind: "http",
            label: form.label,
            host: form.host,
            credential: input.answer.value,
            ...(form.header === undefined ? {} : { header: form.header }),
            ...(form.prefix === undefined ? {} : { prefix: form.prefix }),
            by: input.by,
          },
          context,
        )
      ).id;
    }
  } catch (error) {
    if (error instanceof VaultRefusal || error instanceof ConnectorRefusal)
      return { ok: false, error: error.message };
    throw error;
  }
  await harness.commit(async (tx) => {
    // The signal reads the task, so it goes before this commit's first write.
    await tx.signal(
      form.taskId as TaskId,
      SecureFormAnswered,
      "answer",
      saved === undefined ? { outcome: "declined" } : { outcome: "saved", id: saved },
    );
    const vault = await tx.doc(Vault);
    const index = vault.forms.findIndex((each) => each.id === form.id);
    if (index !== -1) vault.forms.splice(index, 1);
  }, context);
  return { ok: true };
}

/** The prompt's account of the vault: the sites with a login, and how to use one. Never a username or a secret. */
export function renderVault(logins: readonly VaultLoginSummary[]): string {
  const sites = [...new Set(logins.map((login) => login.site))].sort();
  return (
    "The workspace's vault holds logins the person saved, which you use without seeing them. To sign in on a site " +
    "in the workspace's browser, open its sign-in page and call `use_login` with the site; then submit the form. " +
    "When the vault has no login for a site, or an API needs a key no connected app holds, call `request_secret`: " +
    "the person answers a Secure Form in the app and the value goes straight to the vault. Never ask for a password, " +
    "a one-time code or a key in the chat, and never write one to the computer.\n" +
    (sites.length === 0 ? "No login is saved yet." : `Logins saved for: ${sites.join(", ")}.`)
  );
}

/** The vault as an extension: its two tools and its section. */
export function createVaultExtension(config: VaultToolsConfig) {
  const tools = [createUseLoginTool(config), createRequestSecretTool() as ToolRegistration];
  return {
    extension: defineExtension({
      name: "vault",
      tools,
      sections: [
        section("vault", async ({ read }, context) => {
          const vault = await read.snapshot(Vault, context);
          return renderVault(vault?.logins ?? []);
        }),
      ],
    }),
    tools,
  };
}

/** A form as the app shows it: what is asked and why, never the call it wakes. */
export const formSummary = ({
  taskId: _task,
  header: _header,
  prefix: _prefix,
  ...form
}: SecureForm): Omit<SecureForm, "taskId" | "header" | "prefix"> => form;
