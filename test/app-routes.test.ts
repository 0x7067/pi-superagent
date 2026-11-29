import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import WRANGLER from "../wrangler.jsonc?raw";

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
