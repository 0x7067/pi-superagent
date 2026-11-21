import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "vitest";
import {
  addConnector,
  Connectors,
  egressAnswer,
  removeConnector,
  signRequest,
} from "../src/connectors.ts";
import { secretBox } from "../src/secrets.ts";
import {
  egressFetch,
  type EgressSigner,
  sandboxSession,
  SIGNED_HOSTS_TTL_MS,
  type SignedHosts,
} from "../src/sandbox/egress.ts";

const context = BACKGROUND_CONTEXT;
const GITHUB_TOKEN = "ghp_0123456789abcdefABCDEF";
const SESSION = "a".repeat(64);

/** A workspace with connectors, the Session's answer to its egress, and what each request carried as it left. */
async function workspace() {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    context,
  );
  const box = secretBox("test-secrets-key", SESSION);
  let asked = 0;
  const signer: EgressSigner = {
    signEgress: async (url, method) => {
      asked++;
      const connectors = (await harness.snapshot(Connectors, context))?.connectors ?? [];
      return egressAnswer(connectors, box, url, method);
    },
  };
  const sent: Request[] = [];
  const network = async (request: Request) => {
    sent.push(request);
    return new Response("ok");
  };
  const known: SignedHosts = new Map();
  let now = 1_000;
  const send = (url: string, init?: RequestInit) =>
    egressFetch(new Request(url, init), { id: SESSION, signer }, known, now, network);
  return {
    harness,
    box,
    sent,
    send,
    asked: () => asked,
    later: (ms: number) => {
      now += ms;
    },
  };
}

const basic = (token: string) => `Basic ${btoa(`x-access-token:${token}`)}`;

describe("the computer's egress", () => {
  it("gives git on the computer the GitHub connector's token as git's transport, and the computer none", async () => {
    const world = await workspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "github", credential: GITHUB_TOKEN, by: "ada" },
      context,
    );

    // A clone of a private repository: discovery, then the pack, both signed as git sends a token.
    await world.send("https://github.com/acme/private.git/info/refs?service=git-upload-pack");
    await world.send("https://github.com/acme/private.git/git-upload-pack", {
      method: "POST",
      body: "0032want",
    });
    // The REST API takes the connector's bearer token; github.com's pages and other hosts take nothing.
    await world.send("https://api.github.com/repos/acme/private");
    await world.send("https://github.com/acme/private/blob/main/README.md");
    await world.send("https://registry.npmjs.org/left-pad");
    await world.send("http://github.com/acme/private.git/info/refs");

    expect(world.sent.map((request) => request.headers.get("authorization"))).toEqual([
      basic(GITHUB_TOKEN),
      basic(GITHUB_TOKEN),
      `Bearer ${GITHUB_TOKEN}`,
      null,
      null,
      null,
    ]);
    // A signed request answers its redirect as it is: the token goes nowhere but the host it is for.
    expect(world.sent.slice(0, 3).map((request) => request.redirect)).toEqual([
      "manual",
      "manual",
      "manual",
    ]);
    expect(await world.sent[1]?.text()).toBe("0032want");
  });

  it("signs only reads and git's transport, so a write from the computer reaches no app as the person", async () => {
    const world = await workspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "github", credential: GITHUB_TOKEN, by: "ada" },
      context,
    );
    await addConnector(
      world.harness,
      world.box,
      { kind: "slack", credential: "xoxp-0123456789-abcdef", by: "ada" },
      context,
    );

    // Signed: reads, Slack's reading methods, and git's smart HTTP transport (a clone and a push).
    await world.send("https://api.github.com/repos/acme/private");
    await world.send("https://api.github.com/repos/acme/private", { method: "HEAD" });
    await world.send("https://slack.com/api/conversations.history?channel=C1");
    await world.send("https://github.com/acme/private.git/info/refs?service=git-receive-pack");
    await world.send("https://github.com/acme/private.git/git-receive-pack", {
      method: "POST",
      body: "0000",
    });
    const signed = world.sent.splice(0);
    expect(signed.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${GITHUB_TOKEN}`,
      `Bearer ${GITHUB_TOKEN}`,
      "Bearer xoxp-0123456789-abcdef",
      basic(GITHUB_TOKEN),
      basic(GITHUB_TOKEN),
    ]);

    // Unsigned: every write, and a Slack write sent as a GET. The service refuses it; a bot uses http_request, which
    // asks first.
    await world.send("https://api.github.com/repos/acme/private/issues", {
      method: "POST",
      body: "{}",
    });
    await world.send("https://api.github.com/repos/acme/private", { method: "DELETE" });
    await world.send("https://api.github.com/repos/acme/private", { method: "PATCH", body: "{}" });
    await world.send("https://slack.com/api/chat.postMessage?channel=C1&text=hi");
    await world.send("https://slack.com/api/conversations.history", {
      method: "POST",
      body: "channel=C1",
    });
    await world.send("https://github.com/acme/private/upload-pack", { method: "POST" });
    expect(world.sent.map((request) => request.headers.get("authorization"))).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("asks the Session again only for a host it signs, and learns a new connector within seconds", async () => {
    const world = await workspace();
    await world.send("https://registry.npmjs.org/a");
    expect(world.asked()).toBe(1);
    // The workspace signs nothing: requests to any host go straight out without waking the Session.
    await world.send("https://registry.npmjs.org/b");
    await world.send("https://api.linear.app/graphql");
    expect(world.asked()).toBe(1);

    const linear = await addConnector(
      world.harness,
      world.box,
      {
        kind: "http",
        label: "Linear",
        host: "api.linear.app",
        credential: "lin_api_0123456789",
        by: "ada",
      },
      context,
    );
    world.later(SIGNED_HOSTS_TTL_MS + 1);
    await world.send("https://api.linear.app/graphql");
    expect(world.sent.at(-1)?.headers.get("authorization")).toBe("Bearer lin_api_0123456789");
    await world.send("https://registry.npmjs.org/c");
    expect(world.asked()).toBe(2);

    // A connector removed signs nothing more: its host is still asked about, and the Session answers no header.
    await removeConnector(world.harness, linear.id, context);
    await world.send("https://api.linear.app/graphql");
    expect(world.sent.at(-1)?.headers.get("authorization")).toBeNull();
    expect(world.asked()).toBe(3);
  });

  it("serves the sandboxes of a workspace, and no other Nimbus session", () => {
    expect(sandboxSession(`superagent:agent:${SESSION}-computer`)).toBe(SESSION);
    expect(sandboxSession(`superagent:agent:${SESSION}-7`)).toBe(SESSION);
    expect(sandboxSession("superagent:agent:job-123")).toBeUndefined();
    expect(sandboxSession(undefined)).toBeUndefined();
  });

  it("is the one signature the Worker's own requests take too", async () => {
    const world = await workspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "github", credential: GITHUB_TOKEN, by: "ada" },
      context,
    );
    const connectors = (await world.harness.snapshot(Connectors, context))?.connectors ?? [];
    const signed = await signRequest(
      new Request("https://github.com/acme/private/git-receive-pack", { method: "POST" }),
      connectors,
      world.box,
    );
    expect(signed.headers.get("authorization")).toBe(basic(GITHUB_TOKEN));
    expect(
      (await egressAnswer(connectors, world.box, "https://example.com/", "GET")).hosts,
    ).toEqual(["api.github.com", "uploads.github.com", "github.com"]);
  });
});
