import { env as bindings, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { authorize, issuePersonToken, PERSON_TOKEN_TTL_SECONDS } from "../src/auth.ts";
import { accessIssuer, encode } from "./access.ts";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag";
const NOW = 1_800_000_000_000;

const request = (headers: Record<string, string> = {}, query = "") =>
  new Request(`https://agent.example/api/sessions/repo${query}`, { headers });

describe("chat API authorization", () => {
  it("refuses every request when nothing is configured", async () => {
    expect(await authorize(request(), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
    expect(await authorize(request({ Authorization: "Bearer anything" }), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });

  it("accepts the admin token as a bearer header or a socket query, and refuses a wrong one", async () => {
    const env = { ADMIN_TOKEN: "s3cret" };
    expect(await authorize(request({ Authorization: "Bearer s3cret" }), env)).toEqual({
      ok: true,
      via: "token",
    });
    expect(await authorize(request({}, "?token=s3cret"), env)).toEqual({ ok: true, via: "token" });
    expect(await authorize(request({ Authorization: "Bearer s3cres" }), env)).toEqual({
      ok: false,
      reason: "authentication required",
    });
    expect(await authorize(request(), env)).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });

  it("accepts a request Cloudflare Access signed for this application", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const token = await sign({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 });

    expect(
      await authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, {
        fetch: certs,
        now: NOW,
      }),
    ).toEqual({ ok: true, via: "access" });
  });

  it("accepts the Access sign-in from the browser's cookie on a path Access bypasses, and prefers the header", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const valid = { iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 };
    const token = await sign({ ...valid, email: "alice@example.com" });
    const expired = await sign({ ...valid, exp: NOW / 1000 - 1 });
    const check = async (headers: Record<string, string>) =>
      authorize(request(headers), env, { fetch: certs, now: NOW });

    expect(await check({ Cookie: `theme=dark; CF_Authorization=${token}; other=1` })).toEqual({
      ok: true,
      via: "access",
      email: "alice@example.com",
    });
    expect(await check({ Cookie: `CF_Authorization=${expired}` })).toEqual({
      ok: false,
      reason: "Access token expired",
    });
    expect(await check({ Cookie: `XCF_Authorization=${token}` })).toEqual({
      ok: false,
      reason: "authentication required",
    });
    expect(
      await check({ "Cf-Access-Jwt-Assertion": expired, Cookie: `CF_Authorization=${token}` }),
    ).toEqual({ ok: false, reason: "Access token expired" });
  });

  it("takes the cookie only from this origin's own pages, and a socket only with its origin named", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const token = await sign({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 });
    const Cookie = `CF_Authorization=${token}`;
    const own = new URL(request().url).origin;
    const check = async (headers: Record<string, string>) =>
      authorize(request(headers), env, { fetch: certs, now: NOW });
    const refused = { ok: false, reason: "cross-origin request" };

    expect(await check({ Cookie, Origin: own })).toEqual({ ok: true, via: "access" });
    expect(await check({ Cookie, Origin: own, Upgrade: "websocket" })).toEqual({
      ok: true,
      via: "access",
    });
    expect(await check({ Cookie, Origin: "https://evil.example" })).toEqual(refused);
    expect(await check({ Cookie, Origin: "https://evil.example", Upgrade: "websocket" })).toEqual(
      refused,
    );
    expect(await check({ Cookie, Upgrade: "websocket" })).toEqual(refused);
    // Access adds its header to any request that carries the cookie, also one another site's page made: the header
    // counts from this origin's pages, and from clients that name no origin, as the cookie does.
    expect(
      await check({ "Cf-Access-Jwt-Assertion": token, Origin: "https://evil.example" }),
    ).toEqual(refused);
    expect(
      await check({ "Cf-Access-Jwt-Assertion": token, Origin: "null", Upgrade: "websocket" }),
    ).toEqual(refused);
    expect(await check({ "Cf-Access-Jwt-Assertion": token, Origin: own })).toEqual({
      ok: true,
      via: "access",
    });
    expect(await check({ "Cf-Access-Jwt-Assertion": token })).toEqual({ ok: true, via: "access" });
    // A socket that names no origin is no browser's: a script behind a service token.
    expect(await check({ "Cf-Access-Jwt-Assertion": token, Upgrade: "websocket" })).toEqual({
      ok: true,
      via: "access",
    });
  });

  it("reports who Cloudflare Access signed in", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const token = await sign({
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: NOW / 1000 + 60,
      email: "alice@example.com",
    });

    expect(
      await authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, {
        fetch: certs,
        now: NOW,
      }),
    ).toEqual({ ok: true, via: "access", email: "alice@example.com" });
  });

  it("refuses Access tokens that are expired, for another application, from another team, or tampered with", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const check = async (token: string) =>
      authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, { fetch: certs, now: NOW });
    const valid = { iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 };

    expect(await check(await sign({ ...valid, exp: NOW / 1000 - 1 }))).toEqual({
      ok: false,
      reason: "Access token expired",
    });
    expect(await check(await sign({ ...valid, aud: ["other-app"] }))).toEqual({
      ok: false,
      reason: "Access token audience mismatch",
    });
    expect(await check(await sign({ ...valid, iss: "https://evil.cloudflareaccess.com" }))).toEqual(
      {
        ok: false,
        reason: "Access token issuer mismatch",
      },
    );
    const [header, , signature] = (await sign(valid)).split(".");
    const forged = `${header}.${encode({ ...valid, exp: NOW / 1000 + 9999 })}.${signature}`;
    expect(await check(forged)).toEqual({ ok: false, reason: "Access token signature invalid" });
    expect(await check("not-a-jwt")).toEqual({ ok: false, reason: "malformed Access token" });
  });

  it("ignores an Access header while Access is not configured", async () => {
    const { sign } = await accessIssuer();
    const token = await sign({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 });
    expect(await authorize(request({ "Cf-Access-Jwt-Assertion": token }), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });
});

const PERSON_SECRET = "person-secret";
const NOW_SECONDS = NOW / 1000;
/** What issuing a device token and checking one needs: the secret, and the directory that records each token. */
const DEVICES = { PERSON_TOKEN_SECRET: PERSON_SECRET, SESSION_INDEX: bindings.SESSION_INDEX };
const refused = { ok: false, reason: "authentication required" };

/** Signs a payload the way a device token does, so a test can shape the claims. */
async function signedPersonToken(secret: string, claims: object): Promise<string> {
  const payload = encode(claims);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `pst_${payload}.${encode(mac)}`;
}

describe("per-person tokens", () => {
  it("accepts a device token as a bearer header or a socket query, with its email", async () => {
    const { token, id } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    const env = DEVICES;
    const alice = { ok: true, via: "person", email: "alice@example.com", device: id };
    expect(
      await authorize(request({ Authorization: `Bearer ${token}` }), env, { now: NOW }),
    ).toEqual(alice);
    expect(await authorize(request({}, `?token=${token}`), env, { now: NOW })).toEqual(alice);
  });

  it("refuses a device token from its expiry on, and accepts it the second before", async () => {
    const { token, id, expiresAt } = await issuePersonToken(
      DEVICES,
      "alice@example.com",
      NOW_SECONDS,
    );
    const env = DEVICES;
    const headers = { Authorization: `Bearer ${token}` };
    expect(expiresAt).toBe(NOW_SECONDS + PERSON_TOKEN_TTL_SECONDS);
    expect(await authorize(request(headers), env, { now: (expiresAt - 1) * 1000 })).toEqual({
      ok: true,
      via: "person",
      email: "alice@example.com",
      device: id,
    });
    expect(await authorize(request(headers), env, { now: expiresAt * 1000 })).toEqual(refused);
  });

  it("refuses a device token signed with another secret", async () => {
    const { token } = await issuePersonToken(
      { ...DEVICES, PERSON_TOKEN_SECRET: "other-secret" },
      "alice@example.com",
      NOW_SECONDS,
    );
    expect(
      await authorize(
        request({ Authorization: `Bearer ${token}` }),
        { PERSON_TOKEN_SECRET: PERSON_SECRET },
        { now: NOW },
      ),
    ).toEqual(refused);
  });

  it("refuses a device token whose payload was changed under its signature", async () => {
    const { token } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    const signature = token.split(".")[1]!;
    const forged = `pst_${encode({
      email: "mallory@example.com",
      exp: NOW_SECONDS + PERSON_TOKEN_TTL_SECONDS,
    })}.${signature}`;
    expect(
      await authorize(
        request({ Authorization: `Bearer ${forged}` }),
        { PERSON_TOKEN_SECRET: PERSON_SECRET },
        { now: NOW },
      ),
    ).toEqual(refused);
  });

  it("refuses malformed device tokens, including a signed payload without an expiry", async () => {
    const env = { PERSON_TOKEN_SECRET: PERSON_SECRET };
    const values = [
      "pst_",
      "pst_abc",
      "pst_abc.def",
      await signedPersonToken(PERSON_SECRET, { email: "alice@example.com" }),
    ];
    for (const value of values) {
      expect(
        await authorize(request({ Authorization: `Bearer ${value}` }), env, { now: NOW }),
      ).toEqual(refused);
    }
  });

  it("refuses every device token while the secret is empty or missing", async () => {
    const { token } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    const headers = { Authorization: `Bearer ${token}` };
    expect(await authorize(request(headers), { PERSON_TOKEN_SECRET: "" }, { now: NOW })).toEqual(
      refused,
    );
    expect(await authorize(request(headers), {}, { now: NOW })).toEqual(refused);
  });

  it("ignores a claim it does not know, so a token a later version signs still signs in after a rollback", async () => {
    const later = await signedPersonToken(PERSON_SECRET, {
      email: "alice@example.com",
      exp: NOW_SECONDS + 60,
      scope: "chat",
    });
    expect(
      await authorize(request({ Authorization: `Bearer ${later}` }), DEVICES, { now: NOW }),
    ).toEqual({
      ok: true,
      via: "person",
      email: "alice@example.com",
      deviceIssuedAt: (NOW_SECONDS + 60 - PERSON_TOKEN_TTL_SECONDS) * 1000,
    });
  });

  it("refuses a well-signed token the device directory never issued, and every token without the directory", async () => {
    const unknown = await signedPersonToken(PERSON_SECRET, {
      email: "alice@example.com",
      exp: NOW_SECONDS + 60,
      jti: "never-issued",
    });
    expect(
      await authorize(request({ Authorization: `Bearer ${unknown}` }), DEVICES, { now: NOW }),
    ).toEqual({ ok: false, reason: "This device was signed out" });
    const { token } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    expect(
      await authorize(
        request({ Authorization: `Bearer ${token}` }),
        { PERSON_TOKEN_SECRET: PERSON_SECRET },
        { now: NOW },
      ),
    ).toEqual({ ok: false, reason: "This device was signed out" });
  });

  it("refuses a token whose id another person's token was issued under, and still admits theirs", async () => {
    const { token, id } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    const borrowed = await signedPersonToken(PERSON_SECRET, {
      email: "mallory@example.com",
      exp: NOW_SECONDS + 60,
      jti: id,
    });
    expect(
      await authorize(request({ Authorization: `Bearer ${borrowed}` }), DEVICES, { now: NOW }),
    ).toEqual({ ok: false, reason: "This device was signed out" });
    expect(
      await authorize(request({ Authorization: `Bearer ${token}` }), DEVICES, { now: NOW }),
    ).toEqual({ ok: true, via: "person", email: "alice@example.com", device: id });
  });

  it("still accepts the admin token while person tokens are enabled", async () => {
    const env = { ADMIN_TOKEN: "s3cret", PERSON_TOKEN_SECRET: PERSON_SECRET };
    expect(await authorize(request({ Authorization: "Bearer s3cret" }), env, { now: NOW })).toEqual(
      { ok: true, via: "token" },
    );
  });
});

describe("POST /api/tokens", () => {
  const served = {
    ...bindings,
    AUTH: "",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ADMIN_TOKEN: "s3cret",
    PERSON_TOKEN_SECRET: PERSON_SECRET,
  };
  const mint = (headers: Record<string, string>, env: object = served) =>
    worker.fetch(
      new Request("https://agent.example/api/tokens", { method: "POST", headers }),
      env as Parameters<typeof worker.fetch>[1],
    );

  /** An Access assertion for `alice@example.com`, with the team's keys served to the Worker. */
  async function accessCaller(): Promise<Record<string, string>> {
    const { sign, certs } = await accessIssuer();
    vi.stubGlobal("fetch", certs);
    const assertion = await sign({
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: NOW_SECONDS + 60,
      email: "alice@example.com",
    });
    return { "Cf-Access-Jwt-Assertion": assertion };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("mints a device token for the Access caller, which authorize then accepts", async () => {
    const response = await mint(await accessCaller());
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body: { token: string; id: string; expiresAt: number } = await response.json();
    expect(body.expiresAt).toBe(NOW_SECONDS + PERSON_TOKEN_TTL_SECONDS);
    expect(
      await authorize(request({ Authorization: `Bearer ${body.token}` }), DEVICES, { now: NOW }),
    ).toEqual({ ok: true, via: "person", email: "alice@example.com", device: body.id });
  });

  it("refuses a device token caller, so a token cannot renew itself", async () => {
    const { token } = await issuePersonToken(DEVICES, "alice@example.com", NOW_SECONDS);
    const response = await mint({ Authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Only a signed-in person can create a device token",
    });
  });

  it("refuses the admin token caller", async () => {
    const response = await mint({ Authorization: "Bearer s3cret" });
    expect(response.status).toBe(403);
  });

  it("answers 404 while the secret is empty", async () => {
    const response = await mint(await accessCaller(), { ...served, PERSON_TOKEN_SECRET: "" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Device tokens are not enabled" });
  });
});

describe("Ravn instance ownership", () => {
  const shared = {
    ...bindings,
    AUTH: "",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ADMIN_TOKEN: "admin",
    SHARED_INSTANCES: "true",
  };
  const origin = "https://agent.example";
  const path = "/api/instances";
  const id = "bb3d7f00-4e8c-4200-bc83-a59a8c79f9fc";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lists only owned instances and cannot claim another person's ID", async () => {
    const { sign, certs } = await accessIssuer();
    vi.stubGlobal("fetch", certs);
    const bearer = async (email: string, sub: string) => ({
      "Cf-Access-Jwt-Assertion": await sign({
        iss: `https://${TEAM}`,
        aud: [AUD],
        exp: NOW_SECONDS + 60,
        email,
        sub,
      }),
    });
    const alice = await bearer("alice@ravn.co", "alice-subject");
    const bob = await bearer("bob@ravn.co", "bob-subject");
    const outsider = await bearer("alice@other-ravn.co", "outsider-subject");
    const call = (route: string, init: RequestInit) =>
      worker.fetch(new Request(origin + route, init), shared);
    const create = (headers: Record<string, string>, from = origin) =>
      call(path, {
        method: "POST",
        headers: { ...headers, Origin: from, "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });

    // Another site's page is refused before the route reads anything: its sign-in does not count.
    expect((await create(alice, "https://other.example")).status).toBe(401);
    expect((await create(outsider)).status).toBe(403);
    expect((await create({ Authorization: "Bearer admin" })).status).toBe(403);
    const expected = { id, createdAt: NOW };
    expect(await (await create(alice)).json()).toEqual({ instance: expected });
    expect(await (await create(alice)).json()).toEqual({ instance: expected });
    expect(await (await call(path, { headers: alice })).json()).toEqual({ instances: [expected] });
    expect(await (await call(path, { headers: bob })).json()).toEqual({ instances: [] });
    expect((await call(`${path}/${id}`, { headers: bob })).status).toBe(404);
    expect((await create(bob)).status).toBe(409);
    expect(await (await call(`${path}/${id}`, { headers: alice })).json()).toEqual({
      instance: expected,
    });
  });

  it("hosts a person's workspaces beside the instances when it serves no repository", async () => {
    const { sign, certs } = await accessIssuer();
    vi.stubGlobal("fetch", certs);
    const alice = {
      "Cf-Access-Jwt-Assertion": await sign({
        iss: `https://${TEAM}`,
        aud: [AUD],
        exp: NOW_SECONDS + 60,
        email: "alice@ravn.co",
        sub: "alice-workspace-subject",
      }),
    };
    const staging = { ...shared, GITHUB_REPO: "" };
    const call = (route: string, init?: RequestInit) =>
      worker.fetch(new Request(origin + route, init), staging);

    const made = await call("/api/workspaces", {
      method: "POST",
      headers: { ...alice, Origin: origin },
      body: JSON.stringify({ name: "Staging check" }),
    });
    expect(made.status).toBe(200);
    const { workspace } = (await made.json()) as { workspace: { id: string; url: string } };
    expect(workspace.url).toBe(`/ws/${workspace.id}/chat/1`);
    expect(await (await call("/api/workspaces", { headers: alice })).json()).toEqual({
      workspaces: [expect.objectContaining({ id: workspace.id, title: "Staging check" })],
    });
    expect(
      await (await call(`/api/workspaces/${workspace.id}/sessions`, { headers: alice })).json(),
    ).toMatchObject({ sessions: [{ id: "repo", repo: "", url: workspace.url }] });
    // A body reaches the workspace's routes through the Worker: its settings are written and read back.
    const written = await call(`/api/workspaces/${workspace.id}/config`, {
      method: "PUT",
      headers: { ...alice, Origin: origin },
      body: JSON.stringify({ text: "maxDailySpend: 5" }),
    });
    expect(written.status).toBe(200);
    expect(
      await (await call(`/api/workspaces/${workspace.id}/config`, { headers: alice })).json(),
    ).toMatchObject({ override: { text: "maxDailySpend: 5" } });
    // No repository is served: its list is empty, and the instances keep their own router.
    expect(await (await call("/api/sessions", { headers: alice })).json()).toMatchObject({
      sessions: [],
    });
    expect(await (await call(path, { headers: alice })).json()).toEqual({ instances: [] });
    expect((await call("/api/workspaces")).status).toBe(401);
  });

  it("lists the existing repository for every Ravn member and preserves its API and webhook", async () => {
    const { sign, certs } = await accessIssuer();
    vi.stubGlobal("fetch", certs);
    const member = async (username: string) => ({
      "Cf-Access-Jwt-Assertion": await sign({
        iss: `https://${TEAM}`,
        aud: [AUD],
        exp: NOW_SECONDS + 60,
        email: `${username}@ravn.co`,
        sub: `${username}-subject`,
      }),
    });
    const repo = "example/production";
    const deployed = { ...shared, GITHUB_REPO: repo };
    const call = (route: string, init?: RequestInit) =>
      worker.fetch(new Request(origin + route, init), deployed);
    const alice = await member("alice");
    const bob = await member("bob");
    const homepage = await call("/");
    expect(homepage.status).toBe(303);
    expect(homepage.headers.get("Location")).toBe("/setup");
    expect(await (await call("/setup", { headers: bob })).text()).toContain("Your instances");
    const created = await call(path, {
      method: "POST",
      headers: { ...alice, Origin: origin },
      body: JSON.stringify({ id }),
    });
    expect(created.status).toBe(200);
    const repository = { name: repo, url: "/chat/1" };
    expect(await (await call(path, { headers: alice })).json()).toEqual({
      repository,
      instances: [{ id, createdAt: NOW }],
    });
    expect(await (await call(path, { headers: bob })).json()).toEqual({
      repository,
      instances: [],
    });
    for (const headers of [bob, { Authorization: "Bearer admin" }]) {
      expect(await (await call("/api/sessions", { headers })).json()).toMatchObject({
        sessions: [{ id: "repo", repo, url: "/chat/1" }],
      });
    }

    // GitHub's deliveries started work items, which left the core: their path is no longer open without a sign-in.
    const hook = { method: "POST", body: "{}" };
    expect((await call("/api/github/webhook", hook)).status).toBe(401);
    expect((await call(`/api/github/webhook?instance=${id}`, hook)).status).toBe(401);
  });

  it("keeps a shared chat display name separate from the verified GitHub identity", async () => {
    const { sign, certs } = await accessIssuer();
    vi.stubGlobal("fetch", certs);
    const instance = "67d72568-a91c-4687-ac85-ffb5e6d6e2a5";
    const token = await sign({
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: NOW_SECONDS + 60,
      email: "alice@ravn.co",
      sub: "profile-test-owner",
    });
    const headers = { "Cf-Access-Jwt-Assertion": token, Origin: origin };
    const create = await worker.fetch(
      new Request(origin + path, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: instance }),
      }),
      shared,
    );
    expect(create.status).toBe(200);

    const settings = bindings.SESSION_INDEX.getByName(`instance:${instance}`);
    await runInDurableObject(settings, async (actor, state) => {
      await actor.updateGitHubSetup(undefined, {
        kind: "connected",
        revision: "connected-test-fixture",
        connection: {
          app: {
            id: 11,
            slug: "widget-bot",
            clientId: "client",
            clientSecret: "",
            pem: "",
          },
          installation: 12,
          repository: { id: 19, name: "ravn/test", branch: "main" },
          login: "alice-gh",
        },
      });
      await state.storage.put("finished-setup", {
        selection: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
      });
    });
    const socket = await worker.fetch(
      new Request(`${origin}${path}/${instance}/sessions/repo?username=Alice%20Example`, {
        headers: {
          ...headers,
          Upgrade: "websocket",
          "x-superagent-identity": "forged-user",
          "x-superagent-draft-principal": "mallory%40ravn.co",
        },
      }),
      shared,
    );
    expect(socket.status).toBe(101);
    const peer = socket.webSocket;
    if (peer === null || peer === undefined) throw new Error("Expected a shared session socket");
    peer.accept();
    try {
      const attached = await runInDurableObject(
        bindings.SESSIONS.getByName(`instance:${instance}`),
        (_actor, state) =>
          state.getWebSockets().map((connection) => connection.deserializeAttachment()),
      );
      expect(attached).toEqual([
        expect.objectContaining({
          username: "Alice Example",
          identity: "alice-gh",
          draftPrincipal: "alice%40ravn.co",
        }),
      ]);
    } finally {
      peer.close(1000, "Test complete");
    }
  });
});
