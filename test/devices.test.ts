import { env as bindings, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { PERSON_TOKEN_TTL_SECONDS } from "../src/auth.ts";
import { accessIssuer, encode } from "./access.ts";
import { uniqueName } from "./names.ts";
import { DEVICE_HEADER, DEVICE_ISSUED_HEADER } from "../src/auth.ts";
import { DeviceDirectory } from "../src/devices.ts";
import { type WorkspaceId, workspaceSessionName } from "../src/workspaces.ts";

// A person's devices (src/device-routes.ts, src/devices.ts): each device token issued is listed for its person, and
// revoking one refuses that token alone from the next request on. Tokens issued before tokens carried an id stay valid
// until they expire, listed as one "older" entry, and revoking it refuses them all.

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag";
const SECRET = "person-secret";
const ORIGIN = "https://agent.example";
const NOW = 1_800_000_000_000;
const NOW_SECONDS = NOW / 1000;
const DAY = 24 * 60 * 60;

const served = {
  ...bindings,
  AUTH: "",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  ADMIN_TOKEN: "admin",
  PERSON_TOKEN_SECRET: SECRET,
  GITHUB_REPO: "",
};

type Device = {
  id: string;
  label: string;
  issuedAt?: number;
  expiresAt: number;
  lastUsedAt?: number;
  current: boolean;
  older: boolean;
};

const call = (path: string, init: RequestInit = {}, env: object = served) =>
  worker.fetch(new Request(ORIGIN + path, init), env as Parameters<typeof worker.fetch>[1]);

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Whether a token signs in now: a signed-in call answers 200, a refused one 401. */
const signsIn = async (token: string): Promise<boolean> => {
  const status = (await call("/api/identity", { headers: bearer(token) })).status;
  expect([200, 401]).toContain(status);
  return status === 200;
};

const list = async (headers: Record<string, string>, query = ""): Promise<Device[]> => {
  const response = await call(`/api/devices${query}`, { headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { devices: Device[] }).devices;
};

const revoke = (headers: Record<string, string>, id: string) =>
  call(`/api/devices/${id}`, { method: "DELETE", headers });

/** A token signed as tokens were before they carried an id: its email and its expiry alone. */
async function olderToken(email: string, exp: number): Promise<string> {
  const payload = encode({ email, exp });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `pst_${payload}.${encode(mac)}`;
}

describe("a person's devices", () => {
  let signIn: (email: string) => Promise<Record<string, string>>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { sign, certs } = await accessIssuer(TEAM);
    // The Worker reads Access's keys; nothing else reaches a network.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/cdn-cgi/access/certs")
        ? certs(input, init)
        : Response.json({ error: { message: "no network in tests" } }, { status: 400 }),
    );
    signIn = async (email) => ({
      "Cf-Access-Jwt-Assertion": await sign({
        iss: `https://${TEAM}`,
        aud: [AUD],
        // Valid across every instant a test moves the clock to, up to a token's expiry.
        exp: NOW_SECONDS + 365 * DAY,
        email,
      }),
      Origin: ORIGIN,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const person = () => `${uniqueName("person")}@example.com`;

  async function mint(
    access: Record<string, string>,
    label?: string,
  ): Promise<{ token: string; id: string; expiresAt: number }> {
    const response = await call("/api/tokens", {
      method: "POST",
      headers: access,
      ...(label === undefined ? {} : { body: JSON.stringify({ label }) }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  it("lists each token issued for its person, newest first, marking the one that asks", async () => {
    const alice = await signIn(person());
    const laptop = await mint(alice, "  Work   laptop ");
    vi.setSystemTime(NOW + 1000);
    const phone = await mint(alice);

    expect(await list(alice)).toEqual([
      {
        id: phone.id,
        label: "",
        issuedAt: NOW + 1000,
        expiresAt: phone.expiresAt * 1000,
        current: false,
        older: false,
      },
      {
        id: laptop.id,
        label: "Work laptop",
        issuedAt: NOW,
        expiresAt: laptop.expiresAt * 1000,
        current: false,
        older: false,
      },
    ]);
    // The device lists itself as the current one; one without a label is named by the platform it signs in from.
    vi.setSystemTime(NOW + 2000);
    const fromPhone = await list({
      ...bearer(phone.token),
      "User-Agent": "Exact/1 (iPhone; iOS 19.0)",
    });
    expect(fromPhone[0]).toMatchObject({
      id: phone.id,
      label: "iPhone",
      current: true,
      lastUsedAt: NOW + 2000,
    });
    expect(fromPhone[1]).toMatchObject({ id: laptop.id, current: false });
  });

  it("uses one person directory across email case while keeping each sign-in's display name", async () => {
    const email = person();
    const alternate = email.toUpperCase();
    const first = await mint(await signIn(email), "First device");
    const second = await mint(await signIn(alternate), "Second device");
    const created = await call("/api/workspaces", {
      method: "POST",
      headers: bearer(first.token),
      body: JSON.stringify({ name: "Shared owner" }),
    });
    expect(created.status).toBe(200);
    const { workspace } = await created.json<{ workspace: { id: string } }>();
    const scope = `/api/workspaces/${workspace.id}`;

    for (const [device, spelling] of [
      [first, email],
      [second, alternate],
    ] as const) {
      const headers = bearer(device.token);
      const visible = await call(`${scope}/sessions`, { headers });
      expect(visible.status).toBe(200);
      await visible.body?.cancel();
      expect((await list(headers)).map(({ id }) => id).sort()).toEqual(
        [first.id, second.id].sort(),
      );
      for (const path of ["/api/identity", `${scope}/identity`]) {
        const identity = await call(path, { headers });
        expect(identity.status).toBe(200);
        expect(await identity.json()).toEqual({ username: spelling.split("@", 1)[0] });
      }
    }
  });

  it("refuses a revoked token from the next request on, whether or not it was just admitted", async () => {
    const alice = await signIn(person());
    const kept = await mint(alice);
    const revoked = await mint(alice);
    // Admitted twice: the directory has noted its use, and the isolate has seen it pass.
    expect(await signsIn(revoked.token)).toBe(true);
    expect(await signsIn(revoked.token)).toBe(true);

    const response = await revoke(alice, revoked.id);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { devices: Device[] }).devices.map(({ id }) => id)).toEqual([
      kept.id,
    ]);
    const refusal = await call("/api/identity", { headers: bearer(revoked.token) });
    expect(refusal.status).toBe(401);
    expect(await refusal.json()).toEqual({ error: "This device was signed out" });
    // Asked again, from the isolate's memory of the refusal, and through a socket's query.
    expect(await signsIn(revoked.token)).toBe(false);
    expect((await call(`/api/identity?token=${encodeURIComponent(revoked.token)}`)).status).toBe(
      401,
    );
    // Revoking it again answers as the first time did; the other device still signs in.
    expect((await revoke(alice, revoked.id)).status).toBe(200);
    expect(await signsIn(kept.token)).toBe(true);
  });

  it("keeps tokens issued before ids valid, lists them as older, and refuses them all once revoked", async () => {
    const email = person();
    const alice = await signIn(email);
    const before = await olderToken(email, NOW_SECONDS + 30 * DAY);
    const alsoBefore = await olderToken(email, NOW_SECONDS + 60 * DAY);
    const issued = await mint(alice);
    // Another person's older token is theirs to revoke.
    const otherEmail = person();
    const others = await olderToken(otherEmail, NOW_SECONDS + 30 * DAY);

    expect(await list(alice)).toHaveLength(1);
    expect(await signsIn(before)).toBe(true);
    expect(await signsIn(alsoBefore)).toBe(true);
    expect(await signsIn(others)).toBe(true);
    expect((await list(alice)).at(-1)).toEqual({
      id: "older",
      label: "",
      expiresAt: (NOW_SECONDS + 60 * DAY) * 1000,
      lastUsedAt: NOW,
      current: false,
      older: true,
    });

    expect((await revoke(alice, "older")).status).toBe(200);
    expect(await signsIn(before)).toBe(false);
    expect(await signsIn(alsoBefore)).toBe(false);
    expect((await list(alice)).map(({ id }) => id)).toEqual([issued.id]);
    expect(await signsIn(issued.token)).toBe(true);
    expect(await signsIn(others)).toBe(true);
  });

  it("revokes every other device, the older ones too, and keeps the one that asks", async () => {
    const email = person();
    const alice = await signIn(email);
    const asking = await mint(alice);
    const other = await mint(alice);
    const before = await olderToken(email, NOW_SECONDS + 10 * DAY);
    expect(await signsIn(before)).toBe(true);

    const response = await call("/api/devices/revoke-others", {
      method: "POST",
      headers: bearer(asking.token),
    });
    expect(response.status).toBe(200);
    expect((await response.json()) as { devices: Device[] }).toMatchObject({
      devices: [{ id: asking.id, current: true }],
    });
    expect(await signsIn(other.token)).toBe(false);
    expect(await signsIn(before)).toBe(false);
    expect(await signsIn(asking.token)).toBe(true);
  });

  it("lets a person list and revoke only their own devices, and the admin token any", async () => {
    const aliceEmail = person();
    const alice = await signIn(aliceEmail);
    const bob = await signIn(person());
    const hers = await mint(alice);
    const his = await mint(bob);

    expect((await list(bob)).map(({ id }) => id)).toEqual([his.id]);
    expect((await list(bearer(his.token))).map(({ id }) => id)).toEqual([his.id]);
    expect((await call(`/api/devices?person=${aliceEmail}`, { headers: bob })).status).toBe(403);
    expect(
      (await call(`/api/devices?person=${aliceEmail}`, { headers: bearer(his.token) })).status,
    ).toBe(403);
    expect((await revoke(bob, hers.id)).status).toBe(404);
    expect((await revoke(bearer(his.token), hers.id)).status).toBe(404);
    expect(await signsIn(hers.token)).toBe(true);
    // Another site's page cannot revoke with the person's sign-in, and an Access write must name this origin.
    expect((await revoke({ ...alice, Origin: "https://evil.example" }, hers.id)).status).toBe(401);
    const withoutOrigin = new Headers(alice);
    withoutOrigin.delete("Origin");
    expect((await revoke(Object.fromEntries(withoutOrigin), hers.id)).status).toBe(403);
    expect(await signsIn(hers.token)).toBe(true);

    const admin = bearer("admin");
    expect((await call("/api/devices", { headers: admin })).status).toBe(400);
    expect(
      (await list(admin, `?person=${encodeURIComponent(aliceEmail.toUpperCase())}`)).map(
        ({ id }) => id,
      ),
    ).toEqual([hers.id]);
    expect((await revoke(admin, hers.id)).status).toBe(200);
    expect(await signsIn(hers.token)).toBe(false);
    expect(await signsIn(his.token)).toBe(true);
  });

  it("still refuses a token from its expiry on, and lists it no more", async () => {
    const email = person();
    const alice = await signIn(email);
    const issued = await mint(alice);
    const before = await olderToken(email, NOW_SECONDS + DAY);
    expect(await signsIn(issued.token)).toBe(true);
    expect(await signsIn(before)).toBe(true);

    vi.setSystemTime((NOW_SECONDS + DAY) * 1000);
    expect(await signsIn(before)).toBe(false);
    vi.setSystemTime(issued.expiresAt * 1000 - 1000);
    expect(await signsIn(issued.token)).toBe(true);
    vi.setSystemTime(issued.expiresAt * 1000);
    expect(await signsIn(issued.token)).toBe(false);
    expect(await list(await signIn(email))).toEqual([]);
    expect(issued.expiresAt).toBe(NOW_SECONDS + PERSON_TOKEN_TTL_SECONDS);
  });

  it("closes the socket a revoked device holds open, and leaves another device's open", async () => {
    const alice = await signIn(person());
    const made = await call("/api/workspaces", {
      method: "POST",
      headers: alice,
      body: JSON.stringify({ name: "Phone check" }),
    });
    expect(made.status).toBe(200);
    const { workspace } = (await made.json()) as { workspace: { id: string } };
    const revoked = await mint(alice);
    const kept = await mint(alice);

    /** A socket of the workspace's session, opened with a device token as the app opens one, once it has its snapshot. */
    const open = async (token: string) => {
      const response = await call(
        `/api/workspaces/${workspace.id}/sessions/repo?username=Alice&token=${encodeURIComponent(token)}`,
        { headers: { Upgrade: "websocket" } },
      );
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      const closed = new Promise<number>((resolve) =>
        socket.addEventListener("close", (event) => resolve(event.code)),
      );
      socket.accept();
      await new Promise<void>((resolve) =>
        socket.addEventListener("message", (event) => {
          if ((JSON.parse(String(event.data)) as { type?: string }).type === "session.snapshot")
            resolve();
        }),
      );
      return { socket, closed };
    };
    const lost = await open(revoked.token);
    const staying = await open(kept.token);
    let stayingClosed = false;
    void staying.closed.then(() => {
      stayingClosed = true;
    });

    expect((await revoke(alice, revoked.id)).status).toBe(200);
    expect(await lost.closed).toBe(1008);
    expect(stayingClosed).toBe(false);
    staying.socket.close(1000, "test complete");
  });
  it("closes a socket the Worker admitted when its device is revoked before the session registers it", async () => {
    const alice = await signIn(person());
    const made = await call("/api/workspaces", {
      method: "POST",
      headers: alice,
      body: JSON.stringify({ name: "Race check" }),
    });
    const { workspace } = (await made.json()) as { workspace: { id: WorkspaceId } };
    const device = await mint(alice);
    expect((await revoke(alice, device.id)).status).toBe(200);

    // The upgrade as the Worker forwards it once it admitted the token, arriving after the revocation finished.
    const response = await bindings.SESSIONS.getByName(workspaceSessionName(workspace.id)).fetch(
      new Request(`${ORIGIN}/api/sessions/repo?username=Alice`, {
        headers: { Upgrade: "websocket", [DEVICE_HEADER]: device.id },
      }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.addEventListener("close", (event) =>
        resolve({ code: event.code, reason: event.reason }),
      ),
    );
    socket.accept();
    expect(await closed).toEqual({ code: 1008, reason: "This device was signed out" });
  });

  it("refuses a revoked device the computer's browser, its screen's socket and its controls alike", async () => {
    const alice = await signIn(person());
    const made = await call("/api/workspaces", {
      method: "POST",
      headers: alice,
      body: JSON.stringify({ name: "Browser check" }),
    });
    const { workspace } = (await made.json()) as { workspace: { id: string } };
    const device = await mint(alice);
    expect((await revoke(alice, device.id)).status).toBe(200);
    const computer = `/api/workspaces/${workspace.id}/computer`;
    const query = `?token=${encodeURIComponent(device.token)}`;
    expect((await call(`${computer}/status${query}`)).status).toBe(401);
    expect(
      (await call(`${computer}/screen/websockify${query}`, { headers: { Upgrade: "websocket" } }))
        .status,
    ).toBe(401);
    expect(
      (await call(`${computer}/restart`, { method: "POST", headers: bearer(device.token) })).status,
    ).toBe(401);
  });

  it("marks the older devices as the one asking when an older token asks, and revoking them signs it out", async () => {
    const email = person();
    const before = await olderToken(email, NOW_SECONDS + 30 * DAY);
    expect((await list(bearer(before))).map(({ id, current }) => ({ id, current }))).toEqual([
      { id: "older", current: true },
    ]);
    const response = await revoke(bearer(before), "older");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ devices: [] });
    expect(await signsIn(before)).toBe(false);
  });

  it("lists no device whose token an earlier secret signed, once the secret is rotated", async () => {
    const email = person();
    const alice = await signIn(email);
    const before = await mint(alice);
    const older = await olderToken(email, NOW_SECONDS + 30 * DAY);
    expect(await signsIn(older)).toBe(true);
    expect(await list(alice)).toHaveLength(2);

    const rotated = { ...served, PERSON_TOKEN_SECRET: "rotated-secret" };
    const listed = await call("/api/devices", { headers: alice }, rotated);
    expect(await listed.json()).toEqual({ devices: [] });
    expect((await call("/api/identity", { headers: bearer(before.token) }, rotated)).status).toBe(
      401,
    );
    const after = (await (
      await call("/api/tokens", { method: "POST", headers: alice }, rotated)
    ).json()) as { id: string };
    expect(
      (
        (await (await call("/api/devices", { headers: alice }, rotated)).json()) as {
          devices: Device[];
        }
      ).devices.map(({ id }) => id),
    ).toEqual([after.id]);
    // Under the earlier secret again (a rotation rolled back), its devices list as they did.
    expect((await list(alice)).map(({ id }) => id)).toEqual([before.id, "older"]);
  });
  it("keeps the socket of an older token issued after the person's cutoff, as a rollback and a redeploy leave one", async () => {
    const email = person();
    const alice = await signIn(email);
    const made = await call("/api/workspaces", {
      method: "POST",
      headers: alice,
      body: JSON.stringify({ name: "Rollback check" }),
    });
    const { workspace } = (await made.json()) as { workspace: { id: WorkspaceId } };
    const session = bindings.SESSIONS.getByName(workspaceSessionName(workspace.id));
    /** The upgrade as the Worker forwards it for an older token, with or without its issue. */
    const forwarded = async (issuedAt?: number) => {
      const response = await session.fetch(
        new Request(`${ORIGIN}/api/sessions/repo?username=Alice`, {
          headers: {
            Upgrade: "websocket",
            [DEVICE_HEADER]: `older:${email}`,
            ...(issuedAt === undefined ? {} : { [DEVICE_ISSUED_HEADER]: String(issuedAt) }),
          },
        }),
      );
      const socket = response.webSocket!;
      const outcome = new Promise<string>((resolve) => {
        socket.addEventListener("close", (event) => resolve(`closed ${event.code}`));
        socket.addEventListener("message", (event) => {
          if ((JSON.parse(String(event.data)) as { type?: string }).type === "session.snapshot")
            resolve("snapshot");
        });
      });
      socket.accept();
      const result = await outcome;
      if (result === "snapshot") socket.close(1000, "test complete");
      return result;
    };

    // Deployed: an older token is in use, and the person revokes the older devices at NOW.
    const before = await olderToken(email, NOW_SECONDS + 30 * DAY);
    expect(await signsIn(before)).toBe(true);
    expect((await revoke(alice, "older")).status).toBe(200);
    // Rolled back: the earlier version mints a token without an id, a minute after the cutoff.
    vi.setSystemTime(NOW + 60_000);
    const after = await olderToken(email, (NOW + 60_000) / 1000 + PERSON_TOKEN_TTL_SECONDS);
    // Redeployed: the token signs in, and its socket is kept, as the session holds the cutoff against its issue.
    expect(await signsIn(after)).toBe(true);
    const response = await call(
      `/api/workspaces/${workspace.id}/sessions/repo?username=Alice&token=${encodeURIComponent(after)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const kept = new Promise<string>((resolve) => {
      socket.addEventListener("close", (event) => resolve(`closed ${event.code}`));
      socket.addEventListener("message", (event) => {
        if ((JSON.parse(String(event.data)) as { type?: string }).type === "session.snapshot")
          resolve("snapshot");
      });
    });
    socket.accept();
    expect(await kept).toBe("snapshot");
    socket.close(1000, "test complete");
    expect(await forwarded(NOW + 60_000)).toBe("snapshot");
    // A token issued before the cutoff, or one that names no issue, still loses its socket.
    expect(await forwarded(NOW - 1000)).toBe("closed 1008");
    expect(await forwarded()).toBe("closed 1008");
    expect(await signsIn(before)).toBe(false);
    // The token minted after the cutoff is listed among the older devices, so it can be revoked in turn.
    vi.setSystemTime(NOW + 120_000);
    const alsoAlice = await signIn(email);
    expect((await list(alsoAlice)).map(({ id }) => id)).toEqual(["older"]);
    expect((await revoke(alsoAlice, "older")).status).toBe(200);
    expect(await signsIn(after)).toBe(false);
    expect(await list(alsoAlice)).toEqual([]);
  });
});

describe("a device directory an earlier build made", () => {
  it("gains the columns that came later, and admits and lists as a new one does", async () => {
    const stub = bindings.SESSION_INDEX.getByName(uniqueName("early-directory"));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      // The tables as the branch's first build made them, with a row in each.
      sql.exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, person TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
        issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`);
      sql.exec(`CREATE TABLE older_devices (person TEXT PRIMARY KEY, cutoff INTEGER, last_used_at INTEGER,
        expires_at INTEGER)`);
      sql.exec(
        "INSERT INTO devices (id, person, issued_at, expires_at) VALUES ('early', 'ana@x', 1, ?)",
        NOW * 2,
      );
      sql.exec(
        "INSERT INTO older_devices (person, last_used_at, expires_at) VALUES ('ana@x', 1, ?)",
        NOW * 2,
      );

      const directory = new DeviceDirectory(sql);
      const older = {
        person: "ana@x",
        expiresAt: NOW + DAY * 1000,
        issuedAt: NOW - DAY * 1000,
        key: "k",
      };
      expect(directory.admit(older, NOW)).toBe(true);
      directory.record("ana@x", "late", "", NOW, NOW + DAY * 1000, "k");
      // The early row names no secret and is listed no more; the late one and the older devices are.
      expect(directory.list("ana@x", NOW, { key: "k" }).map(({ id }) => id)).toEqual([
        "late",
        "older",
      ]);
    });
  });
});
