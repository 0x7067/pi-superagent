import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../src/index.ts";
import { BrowserComputer } from "../src/sandbox/browser.ts";
import type { DemonstrationInput } from "../src/teach.ts";
import type { RecordedNote } from "../src/voice.ts";
import WRANGLER from "../wrangler.jsonc?raw";
import { accessIssuer } from "./access.ts";

/**
 * The web app's router matches a path only as written, and none of its routes ends in "/" (Exact's route table): a
 * link to `/ws/<id>/` would open no workspace. The Worker answers such a path with the same path without its slash.
 */
describe("the web app's paths", () => {
  // The app's shell, as the assets binding answers every path it has no file for.
  const served = {
    ...env,
    ASSETS: { fetch: async () => new Response("shell") } as unknown as Fetcher,
  };
  const get = (path: string) =>
    worker.fetch(new Request(`https://agent.example${path}`, { redirect: "manual" }), served);

  it.each([
    ["/ws/8202d192-5f3a-4b7c-9d0e-1f2a3b4c5d6e/", "/ws/8202d192-5f3a-4b7c-9d0e-1f2a3b4c5d6e"],
    ["/ws/abc/chat/2/", "/ws/abc/chat/2"],
    ["/ws/abc/activity//", "/ws/abc/activity"],
    ["/chat/1/", "/repo/chat/1"],
    ["/chat/41?decision=k1", "/repo/chat/41?decision=k1"],
    ["/sessions/repo?conversation=41", "/repo/chat/41?conversation=41"],
    ["/sessions/repo", "/repo/chat/1"],
    ["/i/inst-1/library/", "/i/inst-1/library"],
  ])("sends %s to %s", async (from, to) => {
    const response = await get(from);
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe(to);
  });

  it("keeps the query of the path it moves", async () => {
    const response = await get("/ws/abc/chat/3/?decision=k1");
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/ws/abc/chat/3?decision=k1");
  });

  it("never names another host", async () => {
    const response = await get("//evil.example/");
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/evil.example");
  });

  it("is reached before the app's shell, which would answer such a path itself", () => {
    // The deployment's assets run the Worker first only for the paths `run_worker_first` names, each a glob whose `*`
    // matches any characters, slashes too (workers-shared's generateGlobOnlyRuleRegExp).
    const rules = JSON.parse(/"run_worker_first":\s*(\[[^\]]*\])/u.exec(WRANGLER)![1]!) as string[];
    const first = (path: string) =>
      rules.some((rule) =>
        new RegExp(
          `^${rule
            .split("*")
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
            .join(".*")}$`,
          "u",
        ).test(path),
      );
    const redirected = [
      "/ws/abc/",
      "/ws/abc/chat/2/",
      "/chat/1/",
      "/chat/41",
      "/sessions/repo",
      "//evil.example/",
    ];
    expect(redirected.filter((path) => !first(path))).toEqual([]);
    expect(first("/ws/abc")).toBe(false);
    expect(first("/assets/app.js")).toBe(false);
  });

  it("opens the app on the normal URL even when shared instance setup is enabled", async () => {
    for (const GITHUB_REPO of ["", "acme/repo"]) {
      const shared = { ...served, SHARED_INSTANCES: "true", GITHUB_REPO };
      const request = new Request("https://agent.example/", { redirect: "manual" });
      const app = await worker.fetch(request, shared);
      expect(app.status).toBe(200);
      expect(await app.text()).toBe("shell");
    }
  });

  it("leaves the root and the API alone", async () => {
    for (const path of ["/", "/ws/abc"]) {
      const page = await get(path);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("shell");
    }
    const api = await get("/api/sessions/");
    expect(api.status).not.toBe(308);
    await api.body?.cancel();
  });
});

describe("authenticated workspace HTTP paths", () => {
  const call = (path: string, init?: RequestInit, GITHUB_REPO = "architecture-test/repo") =>
    worker.fetch(new Request(`https://agent.example${path}`, init), { ...env, GITHUB_REPO });

  it("keeps the configuration errors and caching policy of each workspace address", async () => {
    const created = await call("/api/workspaces", { method: "POST" });
    expect(created.status).toBe(200);
    const { workspace } = await created.json<{ workspace: { id: string } }>();
    const personal = `/api/workspaces/${workspace.id}`;
    const put = { method: "PUT", body: "{" };

    const repo = await call("/api/config", put);
    expect(repo.status).toBe(400);
    expect(repo.headers.get("Cache-Control")).toBeNull();
    expect(await repo.json()).toEqual({ error: "invalid JSON" });
    expect((await call("/api/config/", put)).status).toBe(404);

    const own = await call(`${personal}/config/`, put);
    expect(own.status).toBe(400);
    expect(own.headers.get("Cache-Control")).toBe("no-store");
    expect(await own.json()).toEqual({ error: "the settings need a text document" });
  });

  it("keeps method hints on private JSON errors", async () => {
    const reply = await call("/api/workspaces", { method: "PATCH" });
    expect(reply.status).toBe(405);
    expect(reply.headers.get("Allow")).toBe("GET, POST");
    expect(reply.headers.get("Cache-Control")).toBe("no-store");
    expect(await reply.json()).toEqual({ error: "Method not allowed" });
  });

  it("retains redirects and method errors when no repository is served", async () => {
    const browser = await call("/api/computer?chat=3", undefined, "");
    expect(browser.status).toBe(308);
    expect(browser.headers.get("Location")).toBe("/api/computer/");
    expect((await call("/api/computer/", undefined, "")).status).toBe(404);

    const page = await call("/api/pages/missing/", { method: "POST" }, "");
    expect(page.status).toBe(405);
    expect(page.headers.get("Allow")).toBe("GET");
    expect((await call("/api/pages/missing/", undefined, "")).status).toBe(404);
    expect(await (await call("/api/triggers/", undefined, "")).json()).toEqual({
      error: "No repository is served",
    });
    expect(await (await call("/api/triggers//", undefined, "")).json()).toEqual({
      error: "Not found",
    });
  });

  it.each([
    { credential: "admin", identity: "admin token", author: "Guest", by: "the admin token" },
    { credential: "Access", identity: "Ada@example.com", author: "Ada", by: "Ada" },
    { credential: "Access service", identity: undefined, author: "Guest", by: "the admin token" },
  ])(
    "attributes workspace HTTP actions to the $credential credential",
    async ({ credential, identity, author, by }) => {
      const origin = "https://agent.example";
      const headers = new Headers({ Origin: origin, "x-superagent-identity": "not-the-caller" });
      const audit: string[] = [];
      const notes: RecordedNote[] = [];
      const demonstrations: DemonstrationInput[] = [];
      const bindings = {
        ...env,
        AUTH: "",
        ADMIN_TOKEN: "test-admin",
        ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        ACCESS_AUD: "test-audience",
        GITHUB_REPO: "architecture-test/repo",
        SESSIONS: {
          idFromName: (name: string) => env.SESSIONS.idFromName(name),
          getByName: () => ({
            voiceNote: async (_id: number, note: RecordedNote) => {
              notes.push(note);
              return { ok: true, submissionId: 1 };
            },
            demonstrated: async (id: number, input: DemonstrationInput) => {
              demonstrations.push(input);
              return { ok: true, conversationId: id, steps: 0 };
            },
            clearConfigOverride: async (by: string) => {
              audit.push(by);
              return { ok: true };
            },
          }),
        } as unknown as Env["SESSIONS"],
        BROWSER: {
          getByName: () => ({
            stopRecording: async () => ({ startedAt: 1, endedAt: 2, steps: [], frames: [] }),
            forgetRecording: async () => {},
          }),
        } as unknown as Env["BROWSER"],
      };
      if (credential === "admin") {
        headers.set("Authorization", "Bearer test-admin");
      } else {
        const now = 1_800_000_000;
        vi.useFakeTimers({ toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        vi.setSystemTime(now * 1000);
        const { sign, certs } = await accessIssuer(bindings.ACCESS_TEAM_DOMAIN);
        vi.stubGlobal("fetch", certs);
        headers.set(
          "Cf-Access-Jwt-Assertion",
          await sign({
            iss: `https://${bindings.ACCESS_TEAM_DOMAIN}`,
            aud: [bindings.ACCESS_AUD],
            exp: now + 60,
            ...(identity === undefined ? {} : { email: ` ${identity} ` }),
          }),
        );
      }
      const request = (path: string, method: string, body?: BodyInit, type?: string) => {
        const sent = new Headers(headers);
        if (type !== undefined) sent.set("Content-Type", type);
        return worker.fetch(
          new Request(`${origin}${path}`, { method, body, headers: sent }),
          bindings,
        );
      };
      const created = await request("/api/workspaces", "POST");
      expect(created.status).toBe(200);
      const { workspace } = await created.json<{ workspace: { id: string } }>();
      for (const scope of ["/api", `/api/workspaces/${workspace.id}`]) {
        const display = scope === "/api" ? "&username=Voice+name" : "";
        const voice = await request(
          `${scope}/voice-notes?conversationId=1&requestId=note&durationMs=2000${display}`,
          "POST",
          new Uint8Array([1]),
          "audio/webm",
        );
        expect(voice.status).toBe(200);
        const browser = await request(`${scope}/computer/record/stop`, "POST", "{}");
        expect(browser.status).toBe(200);
        expect((await request(`${scope}/config`, "DELETE")).status).toBe(200);
      }
      expect(notes.map((note) => [note.author, note.identity])).toEqual([
        ["Voice name", identity],
        [author, identity],
      ]);
      expect(demonstrations.map((demo) => [demo.author, demo.identity])).toEqual([
        [author, identity],
        [author, identity],
      ]);
      expect(audit).toEqual([by, by]);
    },
  );

  it("proxies the browser screen without the Session socket envelope", async () => {
    const envelope = {
      "x-superagent-identity": "not-the-caller",
      "x-superagent-draft-principal": "not-the-owner",
      "x-superagent-device": "not-the-device",
      "x-superagent-device-issued": "1",
    };
    const bindings = {
      ...env,
      AUTH: "",
      ADMIN_TOKEN: "test-admin",
      GITHUB_REPO: "architecture-test/repo",
      BROWSER: {
        getByName: () => ({
          fetch: async (request: Request) => {
            expect(request.method).toBe("GET");
            expect(new URL(request.url).pathname + new URL(request.url).search).toBe(
              "/client.js?screen=3",
            );
            expect(Object.keys(envelope).filter((name) => request.headers.has(name))).toEqual([]);
            return new Response("screen client");
          },
        }),
      } as unknown as Env["BROWSER"],
    };
    const response = await worker.fetch(
      new Request("https://agent.example/api/computer/screen/client.js?screen=3", {
        headers: { ...envelope, Authorization: "Bearer test-admin" },
      }),
      bindings,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("screen client");
  });

  it("hands an authenticated screen upgrade through to the browser port", async () => {
    const privateHeaders = {
      "x-superagent-identity": "not-the-caller",
      "x-superagent-draft-principal": "not-the-owner",
      "x-superagent-device": "not-the-device",
      "x-superagent-device-issued": "1",
      Authorization: "Bearer test-admin",
      Cookie: "CF_Authorization=test-cookie",
      "Cf-Access-Jwt-Assertion": "test-assertion",
      Origin: "https://agent.example",
    };
    const getTcpPort = (port: number) => {
      expect(port).toBe(6901);
      return {
        fetch: (request: Request) => {
          expect(request.method).toBe("GET");
          expect(request.url).toBe("http://localhost:6901/ws?screen=3&quality=high");
          expect(request.headers.get("Upgrade")).toBe("websocket");
          expect(Object.keys(privateHeaders).filter((name) => request.headers.has(name))).toEqual(
            [],
          );
          const [client, server] = Object.values(new WebSocketPair());
          server.accept();
          server.addEventListener("message", ({ data }) => {
            server.send(new TextEncoder().encode(`received ${String(data)}`));
          });
          return new Response(null, { status: 101, webSocket: client });
        },
      };
    };
    // Workerd requires real Durable Object state even when only the container is replaced.
    await runInDurableObject(
      env.SESSION_INDEX.getByName(crypto.randomUUID()),
      async (_index, state) => {
        Object.defineProperty(state, "container", {
          configurable: true,
          value: { running: true, setInactivityTimeout: async () => {}, getTcpPort },
        });
        try {
          const browser = new BrowserComputer(state, env);
          const bindings = {
            ...env,
            AUTH: "",
            ADMIN_TOKEN: "test-admin",
            GITHUB_REPO: "architecture-test/repo",
            BROWSER: { getByName: () => browser } as unknown as Env["BROWSER"],
          };
          const response = await worker.fetch(
            new Request("https://agent.example/api/computer/screen/ws?screen=3&quality=high", {
              headers: { ...privateHeaders, Upgrade: "websocket" },
            }),
            bindings,
          );
          expect(response.status).toBe(101);
          const socket = response.webSocket!;
          socket.binaryType = "arraybuffer";
          const reply = new Promise<unknown>((resolve) =>
            socket.addEventListener("message", ({ data }) => resolve(data), { once: true }),
          );
          socket.accept();
          try {
            socket.send("viewer input");
            const frame = await reply;
            expect(frame).toBeInstanceOf(ArrayBuffer);
            expect(new TextDecoder().decode(frame as ArrayBuffer)).toBe("received viewer input");
          } finally {
            socket.close(1000, "test complete");
          }
        } finally {
          Reflect.deleteProperty(state, "container");
          await state.storage.deleteAlarm();
        }
      },
    );
  });

  it("distinguishes a missing workspace from an expired OAuth start in an existing workspace", async () => {
    const created = await call("/api/workspaces", { method: "POST" });
    expect(created.status).toBe(200);
    const { workspace } = await created.json<{ workspace: { id: string } }>();
    const start = (id: string) => `/api/hooks/oauth/start/w${id}.unused`;
    const missing = await call(start("00000000-0000-4000-8000-000000000000"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Sign-in not found");
    const expired = await call(start(workspace.id));
    expect(expired.status).toBe(410);
    expect(await expired.text()).toContain("Sign-in expired");
  });
});
