import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEvent } from "../src/github/webhook.ts";
import { repoSessionName } from "../src/workspaces.ts";
import { uniqueName } from "./names.ts";

type Holder = { env: Record<string, string | undefined> };
type Reply = { thread: number; body: string };

/**
 * Drives the real session path of a webhook: a session serving `repo`, with GitHub's API answered by a stub.
 * `permission` is what the permission endpoint says; `failComment` makes posting a comment fail.
 */
async function serve(options: { permission: "write" | "read" | "error"; failComment?: boolean }) {
  const repo = `acme/${uniqueName("widgets")}`;
  const replies: Reply[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/contents/.pi/superagent.yml")) {
      return new Response(`repo: ${repo}\nmention: "@widget-bot"\nallow: [alice]\n`);
    }
    if (url.includes("/permission")) {
      if (options.permission === "error") return new Response("forbidden", { status: 403 });
      return new Response(JSON.stringify({ permission: options.permission }));
    }
    const post = /\/issues\/(\d+)\/comments$/.exec(url);
    if (post !== null && init?.method === "POST") {
      if (options.failComment === true) return new Response("down", { status: 502 });
      replies.push({ thread: Number(post[1]), body: JSON.parse(String(init.body)).body });
      // As GitHub answers: the comment it wrote, with the id a rewrite of it goes to.
      return new Response(JSON.stringify({ id: 900 + replies.length }), { status: 201 });
    }
    return new Response("{}", { status: 404 });
  });
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
  const mutable = env as unknown as Record<string, string>;
  const saved = { repo: mutable.GITHUB_REPO, token: mutable.GITHUB_TOKEN };
  await runInDurableObject(stub, async (instance) => {
    (instance as unknown as Holder).env.GITHUB_REPO = repo;
    (instance as unknown as Holder).env.GITHUB_TOKEN = "test-token";
  });
  // The session builds its GitHub client when it starts, so it starts again with the served repository.
  await evictDurableObject(stub);
  const mention = (commentId: number, author: string, thread = 7) =>
    stub.github(
      parseEvent("issue_comment", {
        action: "created",
        repository: { full_name: repo },
        issue: { number: thread, title: "Typo", labels: [] },
        comment: { id: commentId, body: "@widget-bot please fix it", user: { login: author } },
      }),
    );
  const restore = async () => {
    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as Holder).env.GITHUB_REPO = saved.repo;
      (instance as unknown as Holder).env.GITHUB_TOKEN = saved.token;
    });
  };
  return { mention, replies, restore };
}

describe("explaining an ignored request", () => {
  const restores: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(restores.splice(0).map((restore) => restore()));
  });
  const open = async (options: Parameters<typeof serve>[0]) => {
    const served = await serve(options);
    restores.push(served.restore);
    return served;
  };
  const SKIPPED = { result: "skipped: author Dana not in allow list" };

  it("tells a writer once and keeps the webhook result", async () => {
    const { mention, replies } = await open({ permission: "write" });
    expect(await mention(1, "Dana")).toEqual(SKIPPED);
    expect(await mention(2, "Dana")).toEqual(SKIPPED);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ thread: 7 });
    expect(replies[0]!.body).toContain("@Dana I can't take this request");
  });

  it("tells a stranger nothing", async () => {
    const { mention, replies } = await open({ permission: "read" });
    expect(await mention(1, "Dana")).toEqual(SKIPPED);
    expect(replies).toEqual([]);
  });

  it("keeps the result when the permission lookup fails", async () => {
    const { mention, replies } = await open({ permission: "error" });
    expect(await mention(1, "Dana")).toEqual(SKIPPED);
    expect(replies).toEqual([]);
  });

  it("keeps the result when posting the reply fails, and tries again on a later delivery", async () => {
    const { mention, replies } = await open({ permission: "write", failComment: true });
    expect(await mention(1, "Dana")).toEqual(SKIPPED);
    expect(replies).toEqual([]);
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/contents/")) {
        return new Response(
          `repo: ${url.split("/repos/")[1]!.split("/contents")[0]}\nmention: "@widget-bot"\nallow: [alice]\n`,
        );
      }
      if (url.includes("/permission")) return new Response(JSON.stringify({ permission: "write" }));
      replies.push({ thread: 7, body: JSON.parse(String(init?.body)).body });
      return new Response(JSON.stringify({ id: 900 + replies.length }), { status: 201 });
    });
    expect(await mention(2, "Dana")).toEqual(SKIPPED);
    expect(replies).toHaveLength(1);
  });

  it("posts one reply for two deliveries at once", async () => {
    const { mention, replies } = await open({ permission: "write" });
    const results = await Promise.all([mention(1, "Dana"), mention(2, "Dana")]);
    expect(results).toEqual([SKIPPED, SKIPPED]);
    expect(replies).toHaveLength(1);
  });
});
