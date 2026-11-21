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
