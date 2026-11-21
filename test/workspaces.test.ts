import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { workspaceApi, workspaceRoute } from "../src/workspace-routes.ts";
import { SETTINGS_KEYS } from "../src/settings.ts";
import { uniqueName } from "./names.ts";

type Listed = {
  readonly id: string;
  readonly title?: string;
  readonly createdAt: number;
  readonly url: string;
};

/** The workspace routes as one signed-in person calls them. */
const as =
  (email: string) =>
  (path: string, init?: RequestInit): Promise<Response> => {
    const match = workspaceRoute.exec(new URL(`https://agent.example${path}`).pathname);
    if (match === null) throw new Error(`${path} is not a workspace route`);
    return workspaceApi(
      new Request(`https://agent.example${path}`, init),
      env,
      { ok: true, via: "access", email },
      match,
    );
  };

const person = () => `${uniqueName("person")}@example.com`;

async function create(call: ReturnType<typeof as>, body: object = {}): Promise<Listed> {
  const made = await call("/api/workspaces", { method: "POST", body: JSON.stringify(body) });
  expect(made.status).toBe(200);
  return ((await made.json()) as { workspace: Listed }).workspace;
}

describe("workspaces without a repository", () => {
  beforeEach(() => {
    // A bot's run would call its model: nothing here reaches a real provider.
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "no network in tests" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is created by a person, listed for them alone, and reached by no one else", async () => {
    const ana = as(person());
    const bob = as(person());

    const made = await create(ana, { name: "  Trip   planning " });
    expect(made.id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
    expect(made.title).toBe("Trip planning");
    expect(made.url).toBe(`/ws/${made.id}/chat/1`);

    const listed = (await (await ana("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(listed.workspaces.map(({ id }) => id)).toEqual([made.id]);
    const others = (await (await bob("/api/workspaces")).json()) as { workspaces: Listed[] };
    expect(others.workspaces).toEqual([]);

    // Another person's workspace does not exist for them, whichever of its routes they ask.
    for (const path of ["", "/sessions", "/config", "/triggers"])
      expect((await bob(`/api/workspaces/${made.id}${path}`)).status).toBe(404);

    // The same request repeated with the client's own id makes nothing new; another person cannot take that id.
    const id = crypto.randomUUID();
    const first = await create(ana, { id, name: "Taxes" });
    const again = await create(ana, { id, name: "Taxes" });
    expect(again).toEqual(first);
    expect(
      (await bob("/api/workspaces", { method: "POST", body: JSON.stringify({ id }) })).status,
    ).toBe(409);
    expect(
      (
        await ana("/api/workspaces", {
          method: "POST",
          body: JSON.stringify({ id: "not-a-uuid" }),
        })
      ).status,
    ).toBe(400);

    // Its one session stands under its name, with no repository.
    const sessions = (await (await ana(`/api/workspaces/${made.id}/sessions`)).json()) as {
      sessions: Array<{ id: string; title: string; repo: string }>;
    };
    expect(sessions.sessions).toEqual([
      expect.objectContaining({ id: "repo", title: "Trip planning", repo: "" }),
    ]);
  });

  it("keeps its settings in the workspace and refuses a key that is not one", async () => {
    const ana = as(person());
    const { id } = await create(ana);

    const empty = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      file: { keys: string[] };
      override?: unknown;
    };
    expect(empty).toEqual({ file: { keys: [...SETTINGS_KEYS] } });

    const set = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "maxDailySpend: 5\nrecord: true" }),
    });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ ok: true, keys: ["maxDailySpend", "record"] });
    const view = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      override: { text: string; keys: string[] };
    };
    expect(view.override).toMatchObject({
      text: "maxDailySpend: 5\nrecord: true",
      keys: ["maxDailySpend", "record"],
    });

    // A repository's keys are no setting of a workspace: the refusal says which and leaves the settings as they were.
    const refused = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "repo: acme/app" }),
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "`repo` is not a setting",
    );
    const bad = await ana(`/api/workspaces/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ text: "maxDailySpend: lots" }),
    });
    expect(bad.status).toBe(400);
    const kept = (await (await ana(`/api/workspaces/${id}/config`)).json()) as {
      override: { keys: string[] };
    };
    expect(kept.override.keys).toEqual(["maxDailySpend", "record"]);

    expect(await (await ana(`/api/workspaces/${id}/config`, { method: "DELETE" })).json()).toEqual({
      ok: true,
    });
    expect(await (await ana(`/api/workspaces/${id}/config`)).json()).toEqual({
      file: { keys: [...SETTINGS_KEYS] },
    });
  });

  it("names itself in a trigger's URL, and a call with the key reaches its bot", async () => {
    const ana = as(person());
    const { id } = await create(ana);

    const created = await ana(`/api/workspaces/${id}/triggers`, {
      method: "POST",
      body: JSON.stringify({ instruction: "Summarize the new order" }),
    });
    expect(created.status).toBe(200);
    const made = (await created.json()) as { url: string; key: string };
    const url = new URL(made.url);
    expect(url.searchParams.get("workspace")).toBe(id);

    const call = (search: string) =>
      worker.fetch(
        new Request(`https://agent.example${url.pathname}${search}`, {
          method: "POST",
          body: JSON.stringify({ order: 7 }),
          headers: { Authorization: `Bearer ${made.key}`, "Content-Type": "application/json" },
        }),
        env,
      );
    const accepted = await call(url.search);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ result: "accepted" });
    // A workspace nobody created opens no session.
    expect((await call(`?workspace=${crypto.randomUUID()}`)).status).toBe(404);
  });

  it("answers the Worker's own route for the signed-in caller", async () => {
    const created = await worker.fetch(
      new Request("https://agent.example/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ name: "Home" }),
      }),
      env,
    );
    expect(created.status).toBe(200);
    const { workspace } = (await created.json()) as { workspace: Listed };
    const listed = (await (
      await worker.fetch(new Request("https://agent.example/api/workspaces"), env)
    ).json()) as { workspaces: Listed[] };
    expect(listed.workspaces.map(({ id }) => id)).toContain(workspace.id);
    // A page on another origin cannot make one in the person's name.
    const forged = await worker.fetch(
      new Request("https://agent.example/api/workspaces", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: "{}",
      }),
      env,
    );
    expect(forged.status).toBe(403);
  });
});
