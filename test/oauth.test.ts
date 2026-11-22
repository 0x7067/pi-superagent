import { AgentDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { Apps, readApps } from "../src/apps.ts";
import { readSigners } from "../src/connectors.ts";
import { mcpToolName } from "../src/mcp.ts";
import { clientDocumentUrl, openSignIn, SignIns } from "../src/oauth.ts";
import { oauthRoute } from "../src/oauth-routes.ts";
import { appsOperation, oauthHostOf } from "../src/workspace-apps.ts";
import { context, DOCS, ORIGIN, SERVER, startDocs, workspace } from "./apps-world.ts";

describe("signing in to an app's MCP server", () => {
  it("adds the app Needs auth, then signs in with PKCE, a registration of its own and the resource, and connects it", async () => {
    const world = await workspace();
    const { app, signIn, view } = await startDocs(world);
    // Added means installed, not signed in.
    expect(view.apps).toEqual([
      expect.objectContaining({ id: app, status: "needs-auth", signIn: "oauth", accounts: [] }),
    ]);
    expect(view.catalog).toEqual([expect.objectContaining({ id: "docs", added: app })]);
    expect(signIn.url).toMatch(
      /^https:\/\/agent\.example\/api\/hooks\/oauth\/start\/r\.[0-9a-f]{32}$/u,
    );

    const { page, text, started } = await world.browse(signIn.url);
    // The start link set a host-only, secure, HTTP-only cookie that lasts the sign-in's ten minutes.
    expect(started.headers.get("set-cookie")).toMatch(
      /^__Host-pi-sign-in-[0-9a-f]{16}=[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/u,
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(text).toContain("Connected to Docs as ana@example.com; you can close this tab.");

    // Dynamic client registration once, as a web client with the deployment's one redirect URI.
    expect(world.network.seen.registrations).toEqual([
      expect.objectContaining({
        client_name: "pi-superagent",
        redirect_uris: [`${ORIGIN}/api/hooks/oauth/callback`],
        application_type: "web",
        token_endpoint_auth_method: "none",
      }),
    ]);
    const [authorization] = world.network.seen.authorizations;
    expect(authorization?.get("code_challenge_method")).toBe("S256");
    expect(authorization?.get("resource")).toBe(SERVER);
    expect(authorization?.get("state")).toMatch(/^r\.[0-9a-f]{64}$/u);

    const after = await appsOperation(world.host, { op: "view" });
    if (!after.ok) throw new Error(after.error);
    expect(after.view.apps[0]).toMatchObject({
      status: "connected",
      accounts: [
        expect.objectContaining({ who: "ana@example.com", status: "connected", auth: "oauth" }),
      ],
      tools: [{ name: "search", description: "Search the docs", on: true }],
    });
    // Nothing the workspace keeps holds a token in the clear, and the sign-in record is spent.
    const stored = JSON.stringify(await world.harness.snapshot(Apps, context));
    expect(stored).not.toMatch(/at_\d|rt_\d/u);
    expect((await world.harness.snapshot(SignIns, context))?.signIns).toEqual([]);

    // The bot's tool call is signed with the account's token on the way out, and the bot never sees it.
    const tool = mcpToolName("docs", "search");
    expect((await world.harness.snapshot(AgentDoc, world.root.id, context))?.tools).toContain(tool);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "webhooks" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Found it.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search the docs" }, context)
    ).wait(context);
    const call = world.network.seen.calls.find((each) => each.method === "tools/call");
    expect(call?.authorization).toMatch(/^Bearer at_1_/u);
  });

  it("works once: a replayed callback, a callback in another browser and a late one are refused", async () => {
    const world = await workspace();
    const first = await startDocs(world);
    // Another browser (no cookie): refused, and the sign-in still waits for the browser that started it.
    const elsewhere = await world.browse(first.signIn.url, false);
    expect(elsewhere.page.status).toBe(400);
    expect(elsewhere.text).toContain("started in another browser");
    expect((await world.harness.snapshot(SignIns, context))?.signIns).toHaveLength(1);

    const done = await world.browse(first.signIn.url);
    expect(done.text).toContain("Connected to Docs");
    const replay = await world.route(
      new Request(done.callback, { headers: { Cookie: done.cookie } }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("unknown or was already used");
    expect(
      world.network.seen.tokens.filter((form) => form.get("grant_type") === "authorization_code"),
    ).toHaveLength(1);
  });

  it("refuses a callback whose iss is another server's, against a mix-up (RFC 9207)", async () => {
    const world = await workspace({ iss: "https://evil.example" });
    const { signIn } = await startDocs(world);
    const { page, text } = await world.browse(signIn.url);
    expect(page.status).toBe(400);
    expect(text).toContain("did not finish");
    expect(world.network.seen.tokens).toEqual([]);
    expect((await readApps(world.harness, context))[0]?.accounts).toEqual([]);
  });

  it("shows the provider's words when the person declines, and Reconnect starts a new sign-in", async () => {
    const world = await workspace({ deny: true });
    const { signIn } = await startDocs(world);
    const { page, text } = await world.browse(signIn.url);
    expect(page.status).toBe(400);
    expect(text).toContain("Docs said: The person declined");
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]?.status).toBe("needs-auth");
  });

  it("refuses a server whose authorization server does not say it takes PKCE S256", async () => {
    for (const challengeMethods of [null, ["plain"]] as const) {
      const world = await workspace({ challengeMethods });
      const installed = await appsOperation(world.host, {
        op: "install",
        catalog: "docs",
        by: "ada",
      });
      if (!installed.ok) throw new Error(installed.error);
      const started = await appsOperation(world.host, {
        op: "sign-in",
        app: installed.view.apps[0]!.id,
        by: "ada",
      });
      expect(started).toMatchObject({ ok: false, status: 400 });
      expect(!started.ok && started.error).toMatch(/PKCE|S256/u);
    }
  });

  it("uses the deployment's client ID metadata document where the server takes one, and registers nothing", async () => {
    const world = await workspace({ cimd: true });
    const { signIn } = await startDocs(world);
    const { text } = await world.browse(signIn.url);
    expect(text).toContain("Connected to Docs");
    expect(world.network.seen.registrations).toEqual([]);
    expect(world.network.seen.authorizations[0]?.get("client_id")).toBe(
      `${ORIGIN}/api/hooks/oauth/client.json`,
    );
    expect(world.network.seen.documents).toBe(1);
  });

  it("expires a sign-in after ten minutes", async () => {
    const world = await workspace();
    const { signIn } = await startDocs(world);
    world.later(10 * 60 * 1000);
    const started = await world.route(new Request(signIn.url));
    expect(started.status).toBe(410);
    expect(await started.text()).toContain("expired");
  });
});

describe("the client ID metadata document", () => {
  it("is public under /api/hooks, names the client by its own URL, and lists each deployment's callback", async () => {
    const world = await workspace();
    const response = await world.route(new Request(`${ORIGIN}/api/hooks/oauth/client.json`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      client_id: `${ORIGIN}/api/hooks/oauth/client.json`,
      client_name: "pi-superagent",
      redirect_uris: expect.arrayContaining([
        `${ORIGIN}/api/hooks/oauth/callback`,
        "https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/callback",
        "https://pi-superagent-verify.pedroguimaraes.workers.dev/api/hooks/oauth/callback",
      ]),
      token_endpoint_auth_method: "none",
    });
    // A deployment uses its own document; one no provider can read names another, or registers by DCR.
    expect(clientDocumentUrl(ORIGIN)).toBe(`${ORIGIN}/api/hooks/oauth/client.json`);
    expect(clientDocumentUrl(ORIGIN, "off")).toBeUndefined();
    expect(clientDocumentUrl("http://localhost:1355")).toBeUndefined();
    expect(
      clientDocumentUrl(
        "http://localhost:1355",
        "https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/client.json",
      ),
    ).toBe("https://pi-superagent.pedroguimaraes.workers.dev/api/hooks/oauth/client.json");
    expect(oauthRoute.exec("/api/hooks/oauth")).toBeNull();
    expect(oauthRoute.exec("/api/hooks/oauth/start/r.1/x")).toBeNull();
  });
});

describe("an app's OAuth tokens", () => {
  it("refresh once on use for concurrent calls, keep the rotated refresh token, and sign with the new token", async () => {
    // A token that lasts 30 seconds is within the refresh window at once.
    const world = await workspace({ expiresIn: 30 });
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    const signers = await readSigners(world.harness, context, [DOCS]);
    const oauth = signers.find((signer) => signer.sign.kind === "oauth")!;
    const before = world.refreshes();
    const [a, b, c] = await Promise.all([
      world.tokens.access(oauth),
      world.tokens.access(oauth),
      world.tokens.access(oauth),
    ]);
    expect(world.refreshes() - before).toBe(1);
    expect(new Set([a, b, c]).size).toBe(1);
    // A second refresh uses the rotated token: the spent one would be refused.
    const fresh = (await readSigners(world.harness, context, [DOCS])).find(
      (signer) => signer.sign.kind === "oauth",
    )!;
    const again = await world.tokens.access(fresh);
    expect(again).not.toBe(a);
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]?.status).toBe("connected");
  });

  it("set the account Disconnected when the provider refuses the refresh, and the tool says to sign in again", async () => {
    const world = await workspace({ expiresIn: 30 });
    const { signIn } = await startDocs(world);
    await world.browse(signIn.url);
    world.network.revokeAll();
    const tool = mcpToolName("docs", "search");
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "webhooks" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Docs needs a sign-in.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search the docs" }, context)
    ).wait(context);
    const last = (await world.results()).at(-1);
    expect(last?.isError).toBe(true);
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view.apps[0]).toMatchObject({
      status: "disconnected",
      accounts: [expect.objectContaining({ status: "disconnected" })],
    });
  });

  it("are revoked at the provider when the app is removed, and its tools leave every bot", async () => {
    const world = await workspace();
    const { app, signIn } = await startDocs(world);
    await world.browse(signIn.url);
    const removed = await appsOperation(world.host, { op: "remove-app", app });
    expect(removed.ok && removed.view.apps).toEqual([]);
    expect(world.network.seen.revoked.map((form) => form.get("token_type_hint"))).toEqual([
      "refresh_token",
      "access_token",
    ]);
    expect(world.network.seen.revoked[0]?.get("token")).toMatch(/^rt_1_/u);
    expect(world.host.mcp.tools()).toEqual([]);
  });
});

describe("several accounts of one app", () => {
  it("take a label each, and a tool's app_account picks one, which the server never sees", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    const second = await startDocs(world, { label: "personal" });
    await world.browse(second.signIn.url);
    const view = await appsOperation(world.host, { op: "view" });
    if (!view.ok) throw new Error(view.error);
    expect(view.view.apps[0]?.accounts.map((account) => account.label)).toEqual([
      "work",
      "personal",
    ]);
    const tool = world.host.mcp.tools().find((each) => each.name === mcpToolName("docs", "search"));
    expect(tool?.parameters).toMatchObject({
      properties: { app_account: { type: "string", enum: ["work", "personal"] } },
    });
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall(mcpToolName("docs", "search"), { query: "plans", app_account: "personal" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    await (
      await world.root.submit({ type: "input", content: "Search my personal docs" }, context)
    ).wait(context);
    const call = world.network.seen.calls.find((each) => each.method === "tools/call");
    // The second sign-in's token, and the arguments without app_account.
    expect(call?.authorization).toMatch(/^Bearer at_2_/u);
    expect(call?.args).toEqual({ query: "plans" });
  });

  it("removing one account leaves the other signing, and removing the last leaves the app Needs auth", async () => {
    const world = await workspace();
    const first = await startDocs(world, { label: "work" });
    await world.browse(first.signIn.url);
    const second = await startDocs(world, { label: "personal" });
    await world.browse(second.signIn.url);
    const apps = await readApps(world.harness, context);
    const [work, personal] = apps[0]!.accounts;
    const one = await appsOperation(world.host, {
      op: "remove-account",
      app: first.app,
      account: work!.id,
    });
    expect(one.ok && one.view.apps[0]).toMatchObject({
      status: "connected",
      accounts: [expect.objectContaining({ label: "personal" })],
    });
    const none = await appsOperation(world.host, {
      op: "remove-account",
      app: first.app,
      account: personal!.id,
    });
    expect(none.ok && none.view.apps[0]).toMatchObject({ status: "needs-auth", accounts: [] });
    expect(world.host.mcp.tools()).toEqual([]);
    expect(
      world.network.seen.revoked.filter((form) => form.get("token_type_hint") === "refresh_token"),
    ).toHaveLength(2);
  });
});

describe("a custom Remote HTTPS connector", () => {
  it("that answers 401 is added Needs auth and signs in with OAuth, with the person's own client when given", async () => {
    const world = await workspace();
    const added = await appsOperation(world.host, {
      op: "add-custom",
      input: { type: "remote", name: "Team docs", url: SERVER, clientId: "own-client", by: "ada" },
    });
    if (!added.ok) throw new Error(added.error);
    expect(added.view.apps[0]).toMatchObject({
      type: "remote",
      status: "needs-auth",
      signIn: "oauth",
      name: "team-docs",
    });
    const started = await appsOperation(world.host, {
      op: "sign-in",
      app: added.view.apps[0]!.id,
      by: "ada",
    });
    if (!started.ok) throw new Error(started.error);
    // The person's client: no registration, and the authorization request names it.
    expect(world.network.seen.registrations).toEqual([]);
    expect(
      new URL(
        ((await openSignIn(oauthHostOf(world.host), started.signIn!.id)) as { location: string })
          .location,
      ).searchParams.get("client_id"),
    ).toBe("own-client");
  });
});
