import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { dismissApprovals } from "../src/approvals.ts";
import { Apps } from "../src/apps.ts";
import { createConnectorExtension } from "../src/connectors.ts";
import { secretBox } from "../src/secrets.ts";
import {
  answerForm,
  type CdpSession,
  createVaultExtension,
  fillLogin,
  type LoginBrowser,
  saveLogin,
  type SecureForm,
  totpCode,
  Vault,
  VAULT_KIND,
} from "../src/vault.ts";
import { appsOperation } from "../src/workspace-apps.ts";

const context = BACKGROUND_CONTEXT;
const PASSWORD = "correct horse battery staple";
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

type Field = "username" | "password" | "code";

/**
 * A page of the workspace's browser over the DevTools protocol: it is at `href`, shows the sign-in fields given, and
 * records each value written into a field and every command sent. Each fill is one `Runtime.evaluate` that carries the
 * login's site, the field and its value: the page writes the value only while it is on that site, as the real script
 * does in the browser. With `navigate`, the page goes to another address right after that field is written, as a page
 * that redirects mid-fill would. A keystroke (`Input.insertText`) lands in whatever page is there by then.
 */
function page(
  href: string,
  fields: readonly Field[],
  navigate?: { readonly after: Field; readonly to: string },
) {
  const typed: { field: Field | undefined; text: string }[] = [];
  const sent: string[] = [];
  let at = href;
  let focused: Field | undefined;
  const onSite = (site: string) => {
    const host = new URL(at).hostname;
    return host === site || host.endsWith(`.${site}`) ? undefined : host;
  };
  const cdp: CdpSession = {
    send: async (method, params) => {
      sent.push(method);
      if (method === "Input.insertText") typed.push({ field: focused, text: String(params?.text) });
      if (method !== "Runtime.evaluate") return {};
      const expression = String(params?.expression);
      const call = /\)\((\{"site":.*\})\)$/su.exec(expression)?.[1];
      if (call === undefined) return { result: { value: false } };
      const { site, field, value } = JSON.parse(call) as {
        site: string;
        field: Field;
        value: string;
      };
      const off = onSite(site);
      if (off !== undefined) return { result: { value: { off } } };
      if (!fields.includes(field)) return { result: { value: { filled: false } } };
      typed.push({ field, text: value });
      focused = field;
      if (navigate?.after === field) at = navigate.to;
      return { result: { value: { filled: true } } };
    },
  };
  const browser: LoginBrowser = { withPage: (use) => use(cdp) };
  return { cdp, browser, typed, sent };
}

/**
 * Resolves with the forms waiting once one does: it watches the commits from before the request is sent, so the one
 * that opens the form is never missed. A parked call keeps its run waiting, so the harness never goes idle meanwhile.
 */
function formWaits(harness: Harness): Promise<SecureForm[]> {
  return new Promise((resolve) => {
    const observation = harness.observeCommits({
      advance: (publication) => {
        for (const change of publication.changes) {
          if (
            change.type !== "document" ||
            change.kind !== "change" ||
            change.record.kind !== VAULT_KIND
          )
            continue;
          const { forms } = change.value as unknown as { forms: SecureForm[] };
          if (forms.length > 0) {
            observation.detach();
            resolve(structuredClone(forms));
            return;
          }
        }
      },
      end: () => {},
    });
  });
}

async function openWorkspace(browser?: LoginBrowser) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const box = secretBox("test-secrets-key", "workspace-1");
  const vault = createVaultExtension({ box: () => box, browser: () => browser });
  const connectors = createConnectorExtension({ box: () => box });
  const registry = createRegistry();
  registry.install(vault.extension);
  registry.install(connectors.extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context);
  await root.configure(
    {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [vault.extension, connectors.extension],
      tools: [...vault.tools, ...connectors.tools],
    },
    context,
  );
  const results = async () =>
    (await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 200), context)).items
      .slice()
      .reverse()
      .flatMap((entry) => {
        const message = entry.model?.[0];
        if (message?.role !== "toolResult") return [];
        return [
          {
            text: message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(""),
            isError: message.isError === true,
          },
        ];
      });
  const transcript = async () =>
    JSON.stringify(
      (await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 500), context))
        .items,
    );
  return { faux, box, harness, root, results, transcript };
}

describe("one-time codes", () => {
  it("match RFC 6238's SHA-1 test values", async () => {
    // https://www.rfc-editor.org/rfc/rfc6238#appendix-B, seed "12345678901234567890".
    expect(await totpCode(SEED, 59_000, 8)).toBe("94287082");
    expect(await totpCode(SEED, 1_111_111_109_000, 8)).toBe("07081804");
    expect(await totpCode(SEED, 1_234_567_890_000, 8)).toBe("89005924");
    expect(await totpCode(SEED, 2_000_000_000_000, 8)).toBe("69279037");
    expect(await totpCode(SEED.toLowerCase(), 59_000)).toBe("287082");
  });
});

describe("the vault", () => {
  it("fills a saved login into the page without the bot seeing it", async () => {
    const signIn = page("https://github.com/login", ["username", "password"]);
    const world = await openWorkspace(signIn.browser);
    await saveLogin(
      world.harness,
      world.box,
      { site: "https://www.github.com", username: "ada", password: PASSWORD, by: "ada" },
      context,
    );
    expect(JSON.stringify(await world.harness.snapshot(Vault, context))).not.toContain(PASSWORD);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("use_login", { site: "github.com" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("use_login", { site: "linear.app" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Signed in to GitHub; no Linear login.")]),
    ]);
    const settled = await (
      await world.root.submit({ type: "input", content: "Sign in to GitHub and Linear" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(await world.results()).toEqual([
      { text: "filled", isError: false },
      { text: "no login for that site", isError: false },
    ]);
    expect(signIn.typed).toEqual([
      { field: "username", text: "ada" },
      { field: "password", text: PASSWORD },
    ]);
    expect(await world.transcript()).not.toContain(PASSWORD);
  });

  it("types the one-time code where the page asks for one, and nothing into another site", async () => {
    const login = {
      site: "github.com",
      username: "ada",
      password: PASSWORD,
      totp: SEED,
    };
    const second = page("https://github.com/sessions/two-factor", ["code"]);
    expect(await fillLogin(second.cdp, login, 59_000)).toEqual({
      kind: "filled",
      fields: ["code"],
    });
    expect(second.typed).toEqual([{ field: "code", text: "287082" }]);

    const phishing = page("https://github.com.evil.example/login", ["username", "password"]);
    expect(await fillLogin(phishing.cdp, login, 59_000)).toEqual({
      kind: "not-on-site",
      host: "github.com.evil.example",
    });
    expect(phishing.typed).toEqual([]);
    const subdomain = page("https://gist.github.com/login", ["password"]);
    expect((await fillLogin(subdomain.cdp, login, 59_000)).kind).toBe("filled");
  });

  it("types nothing into a page that moved to another site between two fields", async () => {
    const login = { site: "github.com", username: "ada", password: PASSWORD };
    const moving = page("https://github.com/login", ["username", "password"], {
      after: "username",
      to: "https://github.com.evil.example/login",
    });
    expect(await fillLogin(moving.cdp, login, 59_000)).toEqual({
      kind: "not-on-site",
      host: "github.com.evil.example",
    });
    // The username went to github.com before the page moved; the password went nowhere.
    expect(moving.typed).toEqual([{ field: "username", text: "ada" }]);
    expect(moving.sent.filter((method) => method !== "Runtime.evaluate")).toEqual([]);
  });

  it("asks the person through a Secure Form, and the bot learns only that the login was saved", async () => {
    const signIn = page("https://linear.app/login", ["username", "password"]);
    const world = await openWorkspace(signIn.browser);
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("request_secret", {
            kind: "login",
            host: "linear.app",
            label: "Linear login",
            reason: "To read your open issues",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("use_login", { site: "linear.app" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Signed in to Linear.")]),
    ]);
    const opened = formWaits(world.harness);
    const submission = await world.root.submit(
      { type: "input", content: "Check my Linear issues" },
      context,
    );
    // The call waits on the form, which the app shows with what it asks and why.
    const waiting = await opened;
    expect(waiting).toEqual([
      expect.objectContaining({
        kind: "login",
        host: "linear.app",
        label: "Linear login",
        reason: "To read your open issues",
        conversationId: world.root.id,
      }),
    ]);
    expect(
      await answerForm(
        world.harness,
        world.box,
        { id: waiting[0]!.id, answer: { username: "ada", password: PASSWORD }, by: "ada" },
        context,
      ),
    ).toEqual({ ok: true });
    expect((await submission.wait(context)).status).toBe("done");
    expect(await world.results()).toEqual([
      expect.objectContaining({
        isError: false,
        text: expect.stringContaining("saved a login for linear.app"),
      }),
      { text: "filled", isError: false },
    ]);
    expect(signIn.typed.map((each) => each.text)).toEqual(["ada", PASSWORD]);
    const vault = await world.harness.snapshot(Vault, context);
    expect(vault?.forms).toEqual([]);
    expect(vault?.logins).toEqual([
      expect.objectContaining({ site: "linear.app", username: "ada" }),
    ]);
    expect(await world.transcript()).not.toContain(PASSWORD);
  });

  it("keeps an API key given in a Secure Form as a connector of its host", async () => {
    const world = await openWorkspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("request_secret", {
            kind: "secret",
            host: "api.linear.app",
            label: "Linear API key",
            reason: "To file the issue you asked for",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Saved.")]),
    ]);
    const opened = formWaits(world.harness);
    const submission = await world.root.submit({ type: "input", content: "File it" }, context);
    const [form] = await opened;
    const key = "lin_api_0123456789abcdef";
    const answered = await appsOperation(
      {
        harness: world.harness,
        secrets: world.box,
        mcp: { refresh: () => undefined, extension: () => ({ name: "mcp" }), tools: () => [] },
        mcpPort: () => {
          throw new Error("no MCP server in this test");
        },
        slackUrl: () => "/api/hooks/slack",
        bots: async () => [world.root.id],
        context,
      },
      { op: "answer-form", id: form!.id, answer: { value: key }, by: "ada" },
    );
    expect(answered.ok && answered.view.connectors).toEqual([
      expect.objectContaining({
        label: "Linear API key",
        hosts: ["api.linear.app"],
        header: "Authorization",
        prefix: "Bearer ",
      }),
    ]);
    expect(answered.ok && answered.view.forms).toEqual([]);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]?.text).toContain("requests to api.linear.app");
    expect(JSON.stringify(await world.harness.snapshot(Apps, context))).not.toContain(key);
    expect(await world.transcript()).not.toContain(key);
  });

  it("tells the bot when the person declines, and removes the form", async () => {
    const world = await openWorkspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("request_secret", {
            kind: "secret",
            host: "api.linear.app",
            label: "Linear API key",
            reason: "To file the issue",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Understood.")]),
    ]);
    const opened = formWaits(world.harness);
    const submission = await world.root.submit({ type: "input", content: "File it" }, context);
    const [form] = await opened;
    expect(
      await answerForm(
        world.harness,
        world.box,
        { id: form!.id, answer: { decline: true }, by: "ada" },
        context,
      ),
    ).toEqual({ ok: true });
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]).toEqual({
      text: "The person declined to give Linear API key.",
      isError: true,
    });
    expect((await world.harness.snapshot(Vault, context))?.forms).toEqual([]);
    expect((await world.harness.snapshot(Apps, context))?.apps ?? []).toEqual([]);
  });

  it("closes the form when the person writes a new message instead, so the bot reads it now and not in a day", async () => {
    const world = await openWorkspace();
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("request_secret", {
            kind: "secret",
            host: "api.linear.app",
            label: "Linear API key",
            reason: "To file the issue",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Understood.")]),
    ]);
    const opened = formWaits(world.harness);
    const submission = await world.root.submit({ type: "input", content: "File it" }, context);
    await opened;
    // What the session does with a person's new message in a conversation: every card waiting there closes.
    await dismissApprovals(world.harness, world.root.id, "ada", context);
    expect((await submission.wait(context)).status).toBe("done");
    expect((await world.results())[0]).toEqual({
      text: "The person wrote a new message instead of filling in the form for Linear API key. Read it.",
      isError: true,
    });
    expect((await world.harness.snapshot(Vault, context))?.forms).toEqual([]);
  });
});
