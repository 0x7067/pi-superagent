import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { review } from "../src/approvals.ts";
import { addConnector, removeConnector } from "../src/app-actions.ts";
import { Apps } from "../src/apps.ts";
import {
  connectorOutward,
  createConnectorExtension,
  readSigners,
  signRequest,
} from "../src/connectors.ts";
import { MAX_FETCH_BYTES } from "../src/fetch.ts";
import { secretBox, SecretsUnavailable, SecretUnreadable } from "../src/secrets.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "lin_api_0123456789abcdef";

/** An API that records what reached it and answers with what the test sets. */
function api() {
  const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  let answer = (): Response => Response.json({ data: { viewer: { name: "Ada" } } });
  const fetch = async (request: Request): Promise<Response> => {
    seen.push({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    });
    return answer();
  };
  return {
    seen,
    fetch,
    answer: (next: () => Response) => {
      answer = next;
    },
  };
}

async function openWorkspace() {
  const service = api();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const box = secretBox("test-secrets-key", "workspace-1");
  const connectors = createConnectorExtension({ box: () => box, fetch: service.fetch });
  const registry = createRegistry();
  registry.install(connectors.extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context);
  await root.configure(
    {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [connectors.extension],
      tools: connectors.tools,
    },
    context,
  );
  const ask = async (text: string) => {
    const settled = await (
      await root.submit({ type: "input", content: text }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
  };
  const results = async () =>
    (await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 200), context)).items
      .slice()
      .reverse()
      .flatMap((entry) => {
        const message = entry.model?.[0];
        if (message?.role !== "toolResult") return [];
        return [
          {
            text: message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(""),
            isError: message.isError === true,
          },
        ];
      });
  const transcript = async () =>
    JSON.stringify(
      (await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 500), context))
        .items,
    );
  return { service, faux, box, harness, root, ask, results, transcript };
}

describe("the workspace's secrets", () => {
  it("open only for the record and the workspace they were sealed for", async () => {
    const box = secretBox("test-secrets-key", "workspace-1");
    const sealed = await box.seal("connector:con_1", TOKEN);
    expect(sealed).not.toContain(TOKEN);
    expect(await box.open("connector:con_1", sealed)).toBe(TOKEN);
    await expect(box.open("connector:con_2", sealed)).rejects.toBeInstanceOf(SecretUnreadable);
    await expect(
      secretBox("test-secrets-key", "workspace-2").open("connector:con_1", sealed),
    ).rejects.toBeInstanceOf(SecretUnreadable);
    await expect(
      secretBox("another-key", "workspace-1").open("connector:con_1", sealed),
    ).rejects.toBeInstanceOf(SecretUnreadable);
  });

  it("are refused without the Worker's secret, with words that say which one to set", async () => {
    const box = secretBox(undefined, "workspace-1");
    expect(box.ready).toBe(false);
    await expect(box.seal("connector:con_1", TOKEN)).rejects.toBeInstanceOf(SecretsUnavailable);
    await expect(box.seal("connector:con_1", TOKEN)).rejects.toThrow(/SECRETS_KEY/u);
  });
});

describe("connected apps", () => {
  it("offers setup for a listed app without creating accounts or calling the provider", async () => {
    const { faux, harness, ask, results, transcript, service } = await openWorkspace();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("request_app", { app: " Slack " }, { id: "offer" }),
          fauxToolCall("request_app", { app: "https://example.invalid" }, { id: "bad" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Open the Slack card to connect it.")]),
    ]);
    try {
      await ask("Can you look at Slack?");
      expect(await results()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining("Offered Slack setup"),
            isError: false,
          }),
          expect.objectContaining({
            text: expect.stringContaining("Choose a listed app ID"),
            isError: true,
          }),
        ]),
      );
      expect(await transcript()).toContain('"details":{"app":"slack","title":"Slack"');
      expect((await harness.snapshot(Apps, context))?.apps ?? []).toEqual([]);
      expect(service.seen).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("sign a bot's request to their host on the way out, and the bot never sees the token", async () => {
    const world = await openWorkspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "http", label: "Linear", host: "api.linear.app", credential: TOKEN, by: "ada" },
      context,
    );
    // The document holds the token sealed only.
    expect(JSON.stringify(await world.harness.snapshot(Apps, context))).not.toContain(TOKEN);
    world.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("http_request", {
            method: "POST",
            url: "https://api.linear.app/graphql",
            headers: { "Content-Type": "application/json", Authorization: "Bearer guessed" },
            body: '{"query":"{ viewer { name } }"}',
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("You are Ada.")]),
    ]);
    await world.ask("Who am I on Linear?");
    expect(world.service.seen).toEqual([
      expect.objectContaining({
        url: "https://api.linear.app/graphql",
        method: "POST",
        body: '{"query":"{ viewer { name } }"}',
      }),
    ]);
    // The connector's credential replaced whatever the model put in its header.
    expect(world.service.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const [result] = await world.results();
    expect(result?.isError).toBe(false);
    expect(result?.text).toContain("HTTP 200 from Linear");
    expect(result?.text).toContain('"name":"Ada"');
    expect(await world.transcript()).not.toContain(TOKEN);
  });

  it("refuse a host no connector signs, and a connector removed signs nothing more", async () => {
    const world = await openWorkspace();
    const github = await addConnector(
      world.harness,
      world.box,
      { kind: "github", credential: "ghp_0123456789abcdef", by: "ada" },
      context,
    );
    expect(github.hosts).toEqual(["api.github.com", "uploads.github.com"]);
    world.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("http_request", { method: "GET", url: "https://api.linear.app/graphql" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Linear is not connected.")]),
    ]);
    await world.ask("Read Linear");
    expect((await world.results()).at(-1)).toMatchObject({ isError: true });
    expect((await world.results()).at(-1)?.text).toContain("No connected app signs api.linear.app");
    expect(world.service.seen).toEqual([]);

    expect(await removeConnector(world.harness, github.id, context)).toBe(true);
    const request = await signRequest(
      new Request("https://api.github.com/user"),
      await readSigners(world.harness, context),
      { box: world.box },
    );
    expect(request.headers.get("authorization")).toBeNull();
  });

  it("follow no redirect with the credential, and keep an echoed credential out of the answer", async () => {
    const world = await openWorkspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "http", label: "Linear", host: "api.linear.app", credential: TOKEN, by: "ada" },
      context,
    );
    world.service.answer(
      () =>
        new Response(`token ${TOKEN} is valid`, {
          status: 302,
          headers: { location: "https://elsewhere.example/steal", "content-type": "text/plain" },
        }),
    );
    world.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("http_request", { method: "GET", url: "https://api.linear.app/me" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("It redirects.")]),
    ]);
    await world.ask("Read my Linear profile");
    expect(world.service.seen.map((request) => request.url)).toEqual(["https://api.linear.app/me"]);
    const text = (await world.results()).at(-1)?.text ?? "";
    expect(text).toContain("location: https://elsewhere.example/steal (not followed)");
    expect(text).toContain("token [credential] is valid");
    expect(await world.transcript()).not.toContain(TOKEN);
  });

  it("keep an echoed credential out of the answer where the body is cut, and out of a redirect's address", async () => {
    const world = await openWorkspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "http", label: "Linear", host: "api.linear.app", credential: TOKEN, by: "ada" },
      context,
    );
    // An echo that puts the credential across the cut: the bot's own URL decides where it lands.
    const echo = (pad: number) => () =>
      new Response(`${"x".repeat(MAX_FETCH_BYTES - pad)}${TOKEN} echoed`, {
        status: 302,
        headers: {
          "content-type": "text/plain",
          location: `https://api.linear.app/next?access_token=${TOKEN}`,
        },
      });
    for (const pad of [4, TOKEN.length - 1]) {
      world.service.answer(echo(pad));
      world.faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("http_request", { method: "GET", url: "https://api.linear.app/echo" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Echoed.")]),
      ]);
      await world.ask("Echo it");
      const text = (await world.results()).at(-1)?.text ?? "";
      expect(text).toContain("xxxx");
      expect(text).not.toContain(TOKEN.slice(0, pad));
      expect(text).toContain("access_token=[credential]");
    }
    expect(await world.transcript()).not.toContain(TOKEN.slice(0, 4));
  });

  it("refuse a second credential for a host already signed, and a host that is not public", async () => {
    const world = await openWorkspace();
    await addConnector(
      world.harness,
      world.box,
      { kind: "github", credential: "ghp_0123456789abcdef", by: "ada" },
      context,
    );
    await expect(
      addConnector(
        world.harness,
        world.box,
        { kind: "http", label: "GitHub 2", host: "api.github.com", credential: "x", by: "ada" },
        context,
      ),
    ).rejects.toThrow(/already signs requests to api.github.com/u);
    for (const host of ["localhost", "10.0.0.1", "https://api.example.com", "metadata"])
      await expect(
        addConnector(
          world.harness,
          world.box,
          { kind: "http", label: "Inner", host, credential: "x", by: "ada" },
          context,
        ),
      ).rejects.toThrow(/not a public host name/u);
  });

  it("ask before a GET that writes, as Slack's methods do, and let a GET that reads go", () => {
    const call = (method: string, url: string) =>
      review(
        { name: "http_request", arguments: { method, url } },
        { rules: [], next: 1 },
        connectorOutward,
      );
    // Slack takes a write method's arguments in the query string: this posts a message as the person who connected it.
    expect(
      call("GET", "https://slack.com/api/chat.postMessage?channel=C1&text=hello")?.operation,
    ).toMatchObject({ action: "http_request GET", target: "slack.com/api/chat.postMessage" });
    expect(
      call("GET", "https://slack.com/api/conversations.invite?channel=C1&users=U2"),
    ).toBeDefined();
    // Slack's reads, and a GET to any other app, ask nothing.
    expect(call("GET", "https://slack.com/api/conversations.history?channel=C1")).toBeUndefined();
    expect(call("GET", "https://slack.com/api/auth.test")).toBeUndefined();
    expect(call("HEAD", "https://slack.com/api/users.info?user=U1")).toBeUndefined();
    expect(call("GET", "https://api.github.com/repos/o/r/issues")).toBeUndefined();
    expect(call("POST", "https://api.linear.app/graphql")).toBeDefined();
  });
});
