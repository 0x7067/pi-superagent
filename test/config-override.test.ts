import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  ConfigError,
  type ConfigOverride,
  effectiveConfig,
  parseConfig,
} from "../src/github/config.ts";
import { parseEvent, repoSessionName } from "../src/github/webhook.ts";
import worker from "../src/index.ts";
import { PERSON_INPUT_KIND } from "../src/protocol.ts";
import { uniqueName } from "./names.ts";

const FILE = `repo: acme/widgets
mention: "@widget-bot"
allow: [alice]
record: false
`;

/** A broken file: YAML reads `***` as an alias it cannot resolve. */
const BROKEN = `repo: ***
mention: "@widget-bot"
allow: [alice]
`;

const REPAIR = `repo: acme/widgets
mention: "@widget-bot"
allow: [alice]
`;

const override = (text: string, by = "kim"): ConfigOverride => ({
  text,
  by,
  at: 1_700_000_000_000,
});

describe("an override over the file", () => {
  it("applies over the file and leaves every other key to it", () => {
    const effective = effectiveConfig(FILE, override("record: true"));
    expect(effective.config.repo).toBe("acme/widgets");
    expect(effective.config.record).toBe(true);
    expect(effective.overridden).toEqual(["record"]);
    expect(effective.fileProblem).toBeUndefined();
    // Every key the override does not name is the file's, exactly.
    expect(effective.config).toEqual({ ...parseConfig(FILE), record: true });
  });

  it("still applies while the file cannot be parsed, and says why the file gave nothing", () => {
    const effective = effectiveConfig(BROKEN, override(REPAIR));
    expect(effective.config.repo).toBe("acme/widgets");
    expect(effective.overridden).toEqual(["allow", "mention", "repo"]);
    expect(effective.fileProblem).toMatch(/^superagent\.yml: /);
  });

  it("refuses an override it cannot parse, with the message a broken file gets", () => {
    expect(() => effectiveConfig(FILE, override("record: ["))).toThrow(ConfigError);
    expect(() => effectiveConfig(FILE, override("record: ["))).toThrow(/^superagent\.yml: /);
    expect(() => effectiveConfig(FILE, override("record: ["))).toThrow(/in the override/);
  });

  it("restores the file exactly when the override is gone", () => {
    const applied = effectiveConfig(FILE, override("record: true"));
    expect(applied.config.record).toBe(true);
    expect(effectiveConfig(FILE).config).toEqual(parseConfig(FILE));
    expect(effectiveConfig(FILE).overridden).toEqual([]);
  });

  it("refuses a key the file does not define, and any override over no file at all", () => {
    expect(() => effectiveConfig(FILE, override("merge: auto"))).toThrow(
      /an override may not name `merge`, which this file does not define/,
    );
    expect(() => effectiveConfig(null, override("record: true"))).toThrow(/and it has none/);
  });

  it("refuses an override that would leave a decision without a configuration", () => {
    // Alone over a broken file, a single key cannot make a config a decision can read: the refusal names what is
    // missing, as a broken file does.
    expect(() => effectiveConfig(BROKEN, override("record: true"))).toThrow(
      /repo` must be owner\//,
    );
  });
});

type Holder = { env: Record<string, string | undefined> };

/**
 * A session serving a repository of its own, whose GitHub API answers `config`: the real path a delivery and the
 * app's API take.
 */
async function serve(options: { readonly config: string }) {
  const repo = `acme/${uniqueName("widgets")}`;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/contents/.pi/superagent.yml"))
      return new Response(options.config, { status: 200 });
    if (url.includes("/permission")) return new Response(JSON.stringify({ permission: "read" }));
    if (init?.method === "POST") return new Response("{}", { status: 201 });
    return new Response("{}", { status: 404 });
  });
  const stub = env.SESSIONS.getByName(repoSessionName(repo));
  const mutable = env as unknown as Record<string, string | undefined>;
  const saved = mutable.GITHUB_REPO;
  await runInDurableObject(stub, async (instance) => {
    const own = (instance as unknown as Holder).env;
    own.GITHUB_REPO = repo;
    own.GITHUB_BOT_LOGIN = "widget-bot";
    // A client exists only with a token; the stub above answers every call it makes.
    own["GITHUB_" + "TOKEN"] = "test-token";
  });
  // The session builds its GitHub client when it starts, so it starts again with the served repository.
  await evictDurableObject(stub);
  const restore = () => {
    mutable.GITHUB_REPO = saved;
  };
  const mention = (commentId: number, author: string) =>
    stub.github(
      parseEvent("issue_comment", {
        action: "created",
        repository: { full_name: repo },
        issue: { number: 7, title: "Typo", labels: [] },
        comment: { id: commentId, body: "@widget-bot please fix it", user: { login: author } },
      }),
    );
  /** The override's own API, as the app calls it. */
  const api = async (
    method: string,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, any> }> => {
    const response = await worker.fetch(
      new Request("https://example.com/api/config", {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { ...env, GITHUB_REPO: repo },
    );
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };
  /** The machine lines the session wrote into its conversation: what a person reads there. */
  const machineLines = async (): Promise<readonly string[]> => {
    type Entry = { kind: string; data?: { author?: string; text?: string } };
    const response = await worker.fetch(
      new Request("https://example.com/api/sessions/repo?username=Tester", {
        headers: { Upgrade: "websocket" },
      }),
      { ...env, GITHUB_REPO: repo },
    );
    const socket = response.webSocket!;
    socket.accept();
    const view = await new Promise<{ entries: readonly Entry[] }>((resolve) => {
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          conversationId?: number;
          view?: { entries: readonly Entry[] };
        };
        if (frame.type === "conversation.view" && frame.conversationId === 1) {
          resolve(frame.view!);
        }
      });
    });
    socket.close(1000, "test complete");
    return view.entries.flatMap((entry) =>
      entry.kind === PERSON_INPUT_KIND && entry.data?.author === "" && entry.data.text !== undefined
        ? [entry.data.text]
        : [],
    );
  };
  /** The workspace's weekly pool API, as an admitted person calls it. */
  const spend = async (
    method: string,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, any> }> => {
    const response = await worker.fetch(
      new Request("https://example.com/api/spend", {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { ...env, GITHUB_REPO: repo },
    );
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };
  /** The session snapshot a person's app opens with. */
  const snapshot = async (): Promise<{ spend?: unknown }> => {
    const response = await worker.fetch(
      new Request("https://example.com/api/sessions/repo?username=Tester", {
        headers: { Upgrade: "websocket" },
      }),
      { ...env, GITHUB_REPO: repo },
    );
    const socket = response.webSocket!;
    socket.accept();
    const session = await new Promise<{ spend?: unknown }>((resolve) => {
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          session?: { spend?: unknown };
        };
        if (frame.type === "session.snapshot") resolve(frame.session!);
      });
    });
    socket.close(1000, "test complete");
    return session;
  };
  return { repo, stub, mention, api, spend, snapshot, machineLines, restore };
}

describe("the workspace's weekly pool", () => {
  it("is kept in the session: set, read back with the week's spend and its reset, shown in the snapshot, and cleared", async () => {
    const served = await serve({ config: FILE.replace("acme/widgets", "acme/other") });
    try {
      // No pool takes no space in the snapshot, and the week's spend is still read back.
      expect((await served.snapshot()).spend).toBeUndefined();
      const none = await served.spend("GET");
      expect(none.status).toBe(200);
      expect(none.json).toEqual({ usedUsd: 0, resetAt: expect.any(Number) });
      // The week resets on a Monday at 00:00 UTC.
      expect(new Date(none.json.resetAt).getUTCDay()).toBe(1);
      expect(none.json.resetAt % (24 * 60 * 60_000)).toBe(0);

      expect((await served.spend("PUT", { usd: -1 })).status).toBe(400);
      expect((await served.spend("PUT", { usd: "50" })).status).toBe(400);
      const set = await served.spend("PUT", { usd: 50 });
      expect(set.status).toBe(200);
      expect(set.json).toMatchObject({ ok: true, spend: { usedUsd: 0, poolUsd: 50 } });
      expect((await served.spend("GET")).json).toMatchObject({
        usedUsd: 0,
        poolUsd: 50,
        pool: { by: "the admin token" },
      });
      expect((await served.snapshot()).spend).toEqual({
        usedUsd: 0,
        poolUsd: 50,
        resetAt: none.json.resetAt,
      });

      expect((await served.spend("DELETE")).status).toBe(200);
      expect((await served.spend("GET")).json).toEqual({ usedUsd: 0, resetAt: none.json.resetAt });
      expect((await served.snapshot()).spend).toBeUndefined();
    } finally {
      served.restore();
    }
  });
});

describe("the session's override", () => {
  it("changes what a delivery meets, and gives the file back when it is cleared", async () => {
    const served = await serve({ config: FILE.replace("acme/widgets", "acme/other") });
    try {
      // The file names another repository, so this delivery is nobody's.
      expect(await served.mention(1, "Dana")).toEqual({
        result: "ignored: .pi/superagent.yml names acme/other",
      });
      const set = await served.api("PUT", { text: `repo: ${served.repo}` });
      expect(set.status).toBe(200);
      expect(set.json).toMatchObject({ ok: true, keys: ["repo"] });
      // Now the same delivery meets an allow list and answers about its author, which the file alone refused.
      expect(await served.mention(2, "Dana")).toEqual({
        result: "skipped: author Dana not in allow list",
      });
      expect((await served.api("DELETE")).status).toBe(200);
      expect(await served.mention(3, "Dana")).toEqual({
        result: "ignored: .pi/superagent.yml names acme/other",
      });
    } finally {
      served.restore();
    }
  });

  it("applies while the file cannot be parsed, and tells the conversation once", async () => {
    const served = await serve({ config: BROKEN });
    try {
      const set = await served.api("PUT", {
        text: `repo: ${served.repo}\nmention: "@widget-bot"\nallow: [alice]`,
      });
      expect(set.status).toBe(200);
      expect(set.json).toMatchObject({ ok: true, keys: ["allow", "mention", "repo"] });
      // The repair is what decides: the delivery is judged by its allow list, not left unreadable.
      expect(await served.mention(1, "Dana")).toEqual({
        result: "skipped: author Dana not in allow list",
      });
      expect(await served.mention(2, "Dana")).toEqual({
        result: "skipped: author Dana not in allow list",
      });
      const lines = (await served.machineLines()).filter((line) =>
        line.startsWith("Cannot read .pi/superagent.yml"),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/\.pi\/superagent\.yml: /);
    } finally {
      served.restore();
    }
  });

  it("reports a broken file once even with no override, instead of failing in silence", async () => {
    const served = await serve({ config: BROKEN });
    try {
      // Both deliveries meet the same broken file: neither is decided, and neither is silent.
      expect(await served.mention(1, "Dana")).toEqual({
        result: "ignored: .pi/superagent.yml cannot be read",
      });
      expect(await served.mention(2, "Dana")).toEqual({
        result: "ignored: .pi/superagent.yml cannot be read",
      });
      const lines = (await served.machineLines()).filter((line) =>
        line.startsWith("Cannot read .pi/superagent.yml"),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Unresolved alias");
    } finally {
      served.restore();
    }
  });

  it("refuses an override it cannot parse, and one that names a key the file does not define", async () => {
    const served = await serve({ config: FILE });
    try {
      const broken = await served.api("PUT", { text: "record: [" });
      expect(broken.status).toBe(400);
      expect(broken.json.ok).toBe(false);
      expect(broken.json.error).toMatch(/^superagent\.yml: /);
      const added = await served.api("PUT", { text: "merge: auto" });
      expect(added.status).toBe(400);
      expect(added.json.error).toMatch(/may not name `merge`/);
      // Nothing was kept, so nothing is silently half-applied.
      expect((await served.api("GET")).json).toEqual({
        file: { keys: ["repo", "mention", "allow", "record"] },
      });
    } finally {
      served.restore();
    }
  });

  it("shows what is in force, one line, with the action that clears it", async () => {
    const served = await serve({ config: FILE });
    try {
      await served.api("PUT", { text: "record: true" });
      const view = await served.api("GET");
      expect(view.json).toMatchObject({
        file: { keys: ["repo", "mention", "allow", "record"] },
        override: { text: "record: true", by: "the admin token", keys: ["record"] },
      });
      expect(view.json.override.at).toBeGreaterThan(0);
      // Setting it says so once; clearing it says so once, and no decision repeats either.
      expect(
        (await served.machineLines()).filter((line) => line.includes("override set by")),
      ).toHaveLength(1);
      await served.api("DELETE");
      expect(
        (await served.machineLines()).filter((line) => line.includes("override cleared by")),
      ).toHaveLength(1);
      expect((await served.api("GET")).json.override).toBeUndefined();
    } finally {
      served.restore();
    }
  });
});
