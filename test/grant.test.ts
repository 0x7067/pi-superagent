import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_HEADER, withVerifiedIdentity } from "../src/auth.ts";
import { githubGrant, grantSentence, parseGrant, type Grant } from "../src/grant.ts";
import { parseClientCommand } from "../src/protocol.ts";
import { HOST_REQUEST_PREFIX } from "../src/request-ids.ts";
import { parseEvent } from "../src/github/webhook.ts";
import { repoSessionName } from "../src/workspaces.ts";
import { uniqueName } from "./names.ts";

const grant = (overrides: Partial<Grant> = {}): Grant => ({
  source: "github",
  by: "alice",
  strength: "explicit",
  allowedBy: "allow",
  ...overrides,
});

describe("a repository's session", () => {
  it("stops acting once the deployment serves another repository", async () => {
    type Holder = { env: Record<string, string | undefined> };
    const former = `acme/${uniqueName("former")}`;
    const served = `acme/${uniqueName("served")}`;
    const stub = env.SESSIONS.getByName(repoSessionName(former));
    const closed = () =>
      stub.github(
        parseEvent("issues", {
          action: "closed",
          repository: { full_name: served },
          issue: { number: 1 },
        }),
      );
    const serve = async (repo: string | undefined, token: string | undefined) => {
      await runInDurableObject(stub, async (instance) => {
        (instance as unknown as Holder).env.GITHUB_REPO = repo;
        (instance as unknown as Holder).env.GITHUB_TOKEN = token;
      });
      await evictDurableObject(stub);
    };
    const mutable = env as unknown as Record<string, string | undefined>;
    const saved = { repo: mutable.GITHUB_REPO, token: mutable.GITHUB_TOKEN };
    try {
      await serve(served, "test-token");
      // Its alarms still fire with the deployment's new repository in the environment.
      await runDurableObjectAlarm(stub);
      expect(await closed()).toEqual({ result: "github not configured" });
    } finally {
      await serve(saved.repo, saved.token);
    }
  });
});

describe("the grant sentence", () => {
  it("names who asked, where, and what let them in", () => {
    expect(grantSentence(grant())).toBe("Asked by alice on GitHub, allowed by the allow list");
    expect(grantSentence(grant({ allowedBy: "writer" }))).toBe(
      "Asked by alice on GitHub, allowed by write access",
    );
    expect(grantSentence(grant({ allowedBy: "bot" }))).toBe(
      "Asked by alice on GitHub, allowed by bot review",
    );
    expect(grantSentence(grant({ source: "slack" }))).toBe(
      "Asked by alice on Slack, allowed by the allow list",
    );
    expect(grantSentence(grant({ source: "chat", allowedBy: "access" }))).toBe(
      "Asked by alice on the chat, allowed by chat access",
    );
  });

  it("adds the label of the rule that started the work", () => {
    expect(grantSentence(grant({ label: "agent" }))).toBe(
      "Asked by alice on GitHub, allowed by the allow list (label agent)",
    );
  });

  it("says triage proposed an inferred request and who approved it", () => {
    expect(
      grantSentence(grant({ source: "chat", by: "dana@example.com", strength: "inferred" })),
    ).toBe("Proposed by triage, approved by dana@example.com on the chat");
    expect(
      grantSentence({ source: "github", by: "kim", strength: "inferred", allowedBy: "rule" }),
    ).toBe("Opened by kim on GitHub, started by triage under the team's rule");
    expect(
      grantSentence({
        source: "github",
        by: "github-actions",
        strength: "explicit",
        allowedBy: "rule",
      }),
    ).toBe("Asked by github-actions on GitHub, allowed by the team's rule");
  });

  it("says a fork came from another item's message", () => {
    const forked = grant({
      source: "chat",
      allowedBy: "access",
      fork: { item: "#7", conversationId: 2, entry: 12 },
    });
    expect(grantSentence(forked)).toBe("Forked by alice on the chat from #7 at message 12");
    expect(parseGrant(forked)).toEqual(forked);
    expect(parseGrant({ ...forked, fork: { item: "#7", conversationId: 2 } })).toBeUndefined();
  });

  it("reads a grant back and refuses anything else", () => {
    expect(parseGrant(grant({ label: "x" }))).toEqual(grant({ label: "x" }));
    expect(parseGrant({ source: "email" })).toBeUndefined();
    expect(parseGrant(null)).toBeUndefined();
  });

  it("records a bot review as a GitHub grant admitted by the bot", () => {
    expect(githubGrant("review-bot", "bot")).toEqual(grant({ by: "review-bot", allowedBy: "bot" }));
  });
});

describe("the verified identity header", () => {
  const sent = () =>
    new Request("https://agent.example/api/sessions/repo", {
      headers: { [IDENTITY_HEADER]: "forged@example.com", "X-Other": "kept" },
    });

  it("replaces a client-sent header with the Access email", () => {
    const request = withVerifiedIdentity(sent(), {
      ok: true,
      via: "access",
      email: "dana@example.com",
    });
    expect(request.headers.get(IDENTITY_HEADER)).toBe("dana@example.com");
    expect(request.headers.get("X-Other")).toBe("kept");
  });

  it("says admin token when the token authorized the request", () => {
    expect(
      withVerifiedIdentity(sent(), { ok: true, via: "token" }).headers.get(IDENTITY_HEADER),
    ).toBe("admin token");
  });

  it("drops the client's header when nobody was verified", () => {
    expect(
      withVerifiedIdentity(sent(), { ok: true, via: "access" }).headers.has(IDENTITY_HEADER),
    ).toBe(false);
  });
});

type Holder = { env: Record<string, string | undefined> };
type Frame = { session?: { workItems?: Array<{ grant?: Grant }> } };

describe("the grant a GitHub delivery records", () => {
  const restores: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(restores.splice(0).map((restore) => restore()));
  });

  /** A session serving a repository in record, so an accepted request opens an item and runs no worker. */
  async function serve(permission: "write" | "read") {
    const repo = `acme/${uniqueName("widgets")}`;
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input);
      if (url.includes("/contents/.pi/superagent.yml")) {
        return new Response(
          `repo: ${repo}\nmention: "@widget-bot"\nallow: [alice]\nallowWriters: true\nrecord: true\n`,
        );
      }
      if (url.includes("/permission")) return new Response(JSON.stringify({ permission }));
      return new Response("{}", { status: 404 });
    });
    const stub = env.SESSIONS.getByName(repoSessionName(repo));
    const mutable = env as unknown as Record<string, string>;
    const saved = { repo: mutable.GITHUB_REPO, token: mutable.GITHUB_TOKEN };
    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as Holder).env.GITHUB_REPO = repo;
      (instance as unknown as Holder).env.GITHUB_TOKEN = "test-token";
    });
    await evictDurableObject(stub);
    restores.push(async () => {
      await runInDurableObject(stub, async (instance) => {
        (instance as unknown as Holder).env.GITHUB_REPO = saved.repo;
        (instance as unknown as Holder).env.GITHUB_TOKEN = saved.token;
      });
    });
    const mention = (author: string) =>
      stub.github(
        parseEvent("issue_comment", {
          action: "created",
          repository: { full_name: repo },
          issue: { number: 7, title: "Typo", labels: [] },
          comment: { id: 1, body: "@widget-bot please fix it", user: { login: author } },
        }),
      );
    const items = async () => {
      const response = await stub.fetch("https://agent.example/api/sessions/repo", {
        headers: { Upgrade: "websocket" },
      });
      const socket = response.webSocket!;
      const frame = new Promise<Frame>((resolve) => {
        socket.addEventListener("message", (event) => {
          const value: unknown = JSON.parse(String(event.data));
          if (typeof value === "object" && value !== null && "session" in value) {
            resolve(value as Frame);
          }
        });
      });
      socket.accept();
      const snapshot = await frame;
      socket.close(1000, "done");
      return snapshot.session?.workItems ?? [];
    };
    const runFailed = (branch: string) =>
      stub.github(
        parseEvent("workflow_run", {
          action: "completed",
          repository: { full_name: repo },
          workflow_run: {
            id: 901,
            name: "Deploy",
            head_branch: branch,
            head_sha: "abc123",
            html_url: `https://github.com/${repo}/actions/runs/901`,
            event: "push",
            conclusion: "failure",
          },
        }),
      );
    return { mention, items, runFailed };
  }

  it("takes a failed workflow only on the base branch, and only for a commit the agent merged", async () => {
    const { runFailed, items } = await serve("read");
    expect(await runFailed("feature")).toEqual({ result: "ignored: run on feature" });
    expect(await runFailed("main")).toEqual({ result: "no work item" });
    expect(await items()).toEqual([]);
  });

  it("records the allow list for an allow-listed author", async () => {
    const { mention, items } = await serve("read");
    expect((await mention("alice")).result).toContain("record");
    expect((await items())[0]!.grant).toEqual(grant());
  });

  it("records write access for an author admitted only through allowWriters", async () => {
    const { mention, items } = await serve("write");
    expect((await mention("Dana")).result).toContain("record");
    expect((await items())[0]!.grant).toEqual(grant({ by: "Dana", allowedBy: "writer" }));
  });
});

describe("request ids a person may use", () => {
  const prompt = (requestId: string) =>
    JSON.stringify({ type: "prompt.submit", requestId, conversationId: 1, content: "Hi" });

  it("ends every host prefix with a colon", () => {
    for (const prefix of Object.values(HOST_REQUEST_PREFIX))
      expect(prefix.endsWith(":")).toBe(true);
  });

  it("refuses an id with a colon and accepts one without", () => {
    for (const id of ["subagent-final:7", "anything:else", ":"]) {
      expect(() => parseClientCommand(prompt(id))).toThrow("requestId may not contain a colon");
    }
    for (const id of [crypto.randomUUID(), "verify-3"]) {
      expect(parseClientCommand(prompt(id))).toMatchObject({ requestId: id });
    }
  });
});
