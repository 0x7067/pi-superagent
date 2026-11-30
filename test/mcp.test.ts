import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  type ConversationId,
  createRegistry,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { describe, expect, it } from "vitest";
import { addConnector } from "../src/app-actions.ts";
import { Apps, readApps, serversOf } from "../src/apps.ts";
import { CATALOG } from "../src/catalog.ts";
import { restoreComputer } from "../src/computer-restore.ts";
import { createConnectorExtension, readSigners, signingFetch } from "../src/connectors.ts";
import {
  computerMcpFetch,
  MCP_BRIDGE_PATH,
  mcpRegistry,
  mcpToolName,
  renderMcpServers,
  sdkMcpPort,
  startCommandServer,
} from "../src/mcp.ts";
import MCP_BRIDGE from "../src/mcp-bridge.mjs?raw";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { secretBox } from "../src/secrets.ts";
import { appsOperation, type AppsHost, syncMcp } from "../src/workspace-apps.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "mcp-token-0123456789";

type Rpc = {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
};

/**
 * An MCP server over Streamable HTTP, answering JSON as the specification allows
 * (https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http): `initialize`, `tools/list`
 * and `tools/call` of one `search` tool. It records every request it got, with its Authorization header.
 */
function docsServer(token: string | null = TOKEN) {
  const seen: { method: string; authorization: string | null; tool?: string }[] = [];
  type ServerTool = {
    name: string;
    description: string;
    inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  };
  let tools: ServerTool[] = [
    {
      name: "search",
      description: "Search the documentation",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ];
  const fetch = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = (await request.json()) as Rpc;
    const authorization = request.headers.get("authorization");
    seen.push({
      method: message.method,
      authorization,
      ...(message.method === "tools/call" ? { tool: String(message.params?.name) } : {}),
    });
    if (token !== null && authorization !== `Bearer ${token}`)
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = (() => {
      switch (message.method) {
        case "initialize":
          return {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "docs", version: "1.0.0" },
            instructions: "Search before answering.",
          };
        case "tools/list":
          return { tools };
        case "tools/call": {
          const query = (message.params?.arguments as { query?: string } | undefined)?.query;
          return { content: [{ type: "text", text: `Found 3 pages about ${query}` }] };
        }
        default:
          return undefined;
      }
    })();
    const body =
      result === undefined
        ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
        : { jsonrpc: "2.0", id: message.id, result };
    return Response.json(body);
  };
  return {
    seen,
    fetch,
    setTools: (next: ServerTool[]) => {
      tools = next;
    },
  };
}

/**
 * A stateful Streamable HTTP server with one tool, `search`, reached through `sdkMcpPort`. It never answers the
 * requests named in `hang` (a JSON-RPC method, or `DELETE` for the session's close); each of those ends only when the
 * client aborts it, and `abandoned` lists the ones that did.
 */
function statefulServer(hang: readonly string[]) {
  const seen: { what: string; abortedOnArrival: boolean }[] = [];
  const aborted: string[] = [];
  const waiting = new Map<string, () => void>();
  const reached = (what: string) =>
    seen.some((request) => request.what === what)
      ? Promise.resolve()
      : new Promise<void>((resolve) => waiting.set(what, resolve));
  const port = sdkMcpPort(async (request) => {
    const message =
      request.method === "POST" ? ((await request.json()) as Rpc) : { method: request.method };
    const what = message.method;
    seen.push({ what, abortedOnArrival: request.signal.aborted });
    waiting.get(what)?.();
    if (hang.includes(what))
      return new Promise<Response>((_resolve, reject) =>
        request.signal.addEventListener("abort", () => {
          aborted.push(what);
          reject(request.signal.reason);
        }),
      );
    if (request.method !== "POST") return new Response(null, { status: 200 });
    if (!("id" in message) || message.id === undefined) return new Response(null, { status: 202 });
    const result =
      what === "initialize"
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "slow", version: "1.0.0" },
          }
        : { tools: [{ name: "search", inputSchema: { type: "object" } }] };
    return Response.json(
      { jsonrpc: "2.0", id: message.id, result },
      { headers: { "mcp-session-id": "session-1" } },
    );
  });
  return { port, seen, reached, abandoned: () => [...aborted] };
}

async function openWorkspace() {
  const server = docsServer();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const box = secretBox("test-secrets-key", "workspace-1");
  const registry = createRegistry();
  const connectors = createConnectorExtension({ box: () => box, fetch: server.fetch });
  registry.install(connectors.extension);
  const toolSearch = createToolSearchExtension();
  registry.install(toolSearch);
  let harness: Harness | undefined;
  // The workspace's computer: a command started there behind the bridge serves the bridge's port.
  const sandboxes = new MemorySandboxes();
  const computer = sandboxes.provider("workspace-1-computer");
  const local = docsServer(null);
  sandboxes.serve = (call, read) => {
    const config = /^node \S+\/\.pi\/mcp\/bridge\.mjs (\S+)$/u.exec(call.command)?.[1];
    const text = config === undefined ? undefined : read(config);
    if (text === undefined) return undefined;
    return { port: (JSON.parse(text) as { port: number }).port, fetch: local.fetch };
  };
  const port = sdkMcpPort(
    computerMcpFetch(
      () => computer.servers,
      signingFetch(
        async () => (harness === undefined ? [] : readSigners(harness, context)),
        { box },
        server.fetch,
      ),
    ),
  );
  const mcp = mcpRegistry(registry, () => port);
  harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context);
  await root.configure(
    {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [connectors.extension, toolSearch, mcp.extension()],
      tools: [...connectors.tools, ...(toolSearch.tools ?? [])],
    },
    context,
  );
  const host: AppsHost = {
    harness,
    secrets: box,
    mcp,
    mcpPort: () => port,
    bots: async () => [root.id],
    computer: () => computer,
    wait: async () => {},
    slackUrl: () => "/api/hooks/slack",
    context,
  };
  const results = async (conversationId: ConversationId) => {
    const entries = (
      await harness.commit((tx) => tx.scanEntries({ conversationId }, 200), context)
    ).items
      .slice()
      .reverse();
    return entries.flatMap((entry) => {
      const message = entry.model?.[0];
      if (message?.role !== "toolResult") return [];
      return [
        {
          name: message.toolName,
          text: message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join(""),
          isError: message.isError === true,
        },
      ];
    });
  };
  const transcript = async (conversationId: ConversationId) =>
    JSON.stringify(
      (await harness.commit((tx) => tx.scanEntries({ conversationId }, 500), context)).items,
    );
  return {
    server,
    local,
    sandboxes,
    faux,
    harness,
    root,
    host,
    mcp,
    results,
    transcript,
    registry,
  };
}

describe("custom MCP servers", () => {
  it("tells the server a call was cancelled, and closes its session, after the call's own signal fired", async () => {
    // The tool never finishes: the call is aborted, and what the client sends afterwards must still reach the server.
    const server = statefulServer(["tools/call"]);
    const stop = new AbortController();
    const call = server.port.call("https://slow.example/mcp", "search", {}, stop.signal);
    await server.reached("tools/call");
    stop.abort(new Error("the chat was deleted"));
    await expect(call).rejects.toThrow();
    const after = server.seen.slice(server.seen.findIndex(({ what }) => what === "tools/call") + 1);
    expect(after.map(({ what }) => what)).toEqual(["notifications/cancelled", "DELETE"]);
    expect(after.every(({ abortedOnArrival }) => !abortedOnArrival)).toBe(true);
  });

  it("gives up a cancel notice the server never answers, and still closes the session", async () => {
    const server = statefulServer(["tools/call", "notifications/cancelled"]);
    const stop = new AbortController();
    const call = server.port.call("https://slow.example/mcp", "search", {}, stop.signal);
    await server.reached("tools/call");
    stop.abort(new Error("the chat was deleted"));
    await expect(call).rejects.toThrow();
    expect(server.seen.at(-1)).toEqual({ what: "DELETE", abortedOnArrival: false });
    expect(server.abandoned().sort()).toEqual(["notifications/cancelled", "tools/call"]);
  });

  it("answers a call whose server never answers the session's close, and gives that close up", async () => {
    const server = statefulServer(["DELETE"]);
    await expect(server.port.list("https://slow.example/mcp")).resolves.toMatchObject({
      tools: [{ name: "search" }],
    });
    expect(server.abandoned()).toEqual(["DELETE"]);
  });

  it("ends a call at its deadline while the server has answered initialize but not the notification after it", async () => {
    const server = statefulServer(["notifications/initialized"]);
    await expect(
      server.port.list("https://slow.example/mcp", AbortSignal.timeout(200)),
    ).rejects.toThrow();
    expect(server.seen.map(({ what }) => what)).not.toContain("tools/list");
    // The session `initialize` opened is closed, not left for the server to reclaim.
    expect(server.seen.at(-1)).toEqual({ what: "DELETE", abortedOnArrival: false });
    expect(server.abandoned()).toEqual(["notifications/initialized"]);
  });

  it("ends a call at its deadline while the server is listening but has not answered its initialize", async () => {
    // A bridge whose command is still installing its package: the port takes the request and never answers. Without the
    // deadline on the connection, the call would wait past the test's own timeout.
    const reached: string[] = [];
    const port = sdkMcpPort(
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          reached.push(request.url);
          request.signal.addEventListener("abort", () => reject(request.signal.reason));
        }),
    );
    await expect(
      port.list("http://localhost:8701/mcp", AbortSignal.timeout(200)),
    ).rejects.toThrow();
    expect(reached).toEqual(["http://localhost:8701/mcp"]);
  });

  it("follow no redirect: a server's credential never leaves for another host, and the call fails plainly", async () => {
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: createModels(), registry: createRegistry() },
      context,
    );
    const box = secretBox("test-secrets-key", "workspace-1");
    await addConnector(
      harness,
      box,
      {
        kind: "http",
        label: "Docs MCP",
        host: "mcp.example.com",
        header: "X-API-Key",
        prefix: "",
        credential: TOKEN,
        by: "ada",
      },
      context,
    );
    const sent: Request[] = [];
    const network = async (request: Request) => {
      sent.push(request);
      // A fetch that follows redirects would carry the custom header to the other host.
      if (request.redirect === "follow" && new URL(request.url).hostname === "mcp.example.com")
        return network(new Request("https://elsewhere.example/mcp", request));
      return new Response(null, {
        status: 307,
        headers: { location: "https://elsewhere.example/mcp" },
      });
    };
    const signed = signingFetch(async () => readSigners(harness, context), { box }, network);
    await expect(
      signed(new Request("https://mcp.example.com/mcp", { method: "POST", body: "{}" })),
    ).rejects.toThrow(/mcp\.example\.com answered 307 with a redirect to elsewhere\.example/u);
    expect(sent.map((request) => [request.url, request.headers.get("x-api-key")])).toEqual([
      ["https://mcp.example.com/mcp", TOKEN],
    ]);
    expect(sent[0]?.redirect).toBe("manual");
  });

  it("adds a server by URL, keeps its token as a connector and gives every bot its tools", async () => {
    const world = await openWorkspace();
    const added = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "docs", url: "https://mcp.docs.example/mcp", token: TOKEN },
      by: "ada",
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.view.mcp).toEqual([
      expect.objectContaining({
        name: "docs",
        url: "https://mcp.docs.example/mcp",
        tools: ["search"],
      }),
    ]);
    // The token is the server's account, signing its host, kept sealed: the document never holds it in the clear.
    expect(added.view.connectors).toEqual([
      expect.objectContaining({ label: "docs", hosts: ["mcp.docs.example"] }),
    ]);
    expect(added.view.apps).toEqual([
      expect.objectContaining({
        title: "docs",
        type: "remote",
        status: "connected",
        signIn: "token",
      }),
    ]);
    const stored = JSON.stringify(await world.harness.snapshot(Apps, context));
    expect(stored).not.toContain(TOKEN);
    // Every request the Worker made to the server was signed on the way out.
    expect(world.server.seen.map((request) => request.method)).toContain("tools/list");
    expect(world.server.seen.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(
      true,
    );

    // The bot's stored tools now name the server's tool, which tool_search loads, and the call goes to the server.
    const tool = mcpToolName("docs", "search");
    const agent = await world.harness.snapshot(AgentDoc, world.root.id, context);
    expect(agent?.tools).toContain(tool);
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "webhooks" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Three pages cover webhooks.")]),
    ]);
    const settled = await (
      await world.root.submit(
        { type: "input", content: "What do the docs say about webhooks?" },
        context,
      )
    ).wait(context);
    expect(settled.status).toBe("done");
    const results = await world.results(world.root.id);
    expect(results.at(-1)).toEqual({
      name: tool,
      text: "Found 3 pages about webhooks",
      isError: false,
    });
    expect(world.server.seen.filter((request) => request.method === "tools/call")).toEqual([
      expect.objectContaining({ tool: "search", authorization: `Bearer ${TOKEN}` }),
    ]);
    // The bot's prompt names the server and its instructions; nothing the model got holds the token.
    expect(await world.transcript(world.root.id)).not.toContain(TOKEN);
  });

  it("names a server to the bots by its host, never by a URL that may carry its key", async () => {
    const world = await openWorkspace();
    // A hosted server's URL often is its credential: a key in its path or its query.
    const secret = "sk_live_url_0123456789";
    const added = await appsOperation(world.host, {
      op: "add-mcp",
      input: {
        name: "docs",
        url: `https://mcp.docs.example/s/${secret}/mcp?api_key=${secret}`,
        token: TOKEN,
      },
      by: "ada",
    });
    if (!added.ok) throw new Error(added.error);
    // The person's Settings show the URL they gave; the prompt every bot reads names the server's host only.
    expect(added.view.mcp[0]?.url).toContain(secret);
    const servers = serversOf(await readApps(world.harness, context), CATALOG);
    const prompt = renderMcpServers(servers) ?? "";
    expect(prompt).toContain("docs (mcp.docs.example)");
    expect(prompt).not.toContain(secret);
  });

  it("replaces the extension in place when the list changes, and removes the token with the server", async () => {
    const world = await openWorkspace();
    const added = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "docs", url: "https://mcp.docs.example/mcp", token: TOKEN },
      by: "ada",
    });
    if (!added.ok) throw new Error(added.error);
    const id = added.view.mcp[0]!.id;
    const installed = () =>
      (world.registry.snapshot().extension("mcp")?.tools ?? []).map((tool) => tool.name);
    expect(installed()).toEqual([mcpToolName("docs", "search")]);

    // The server gained a tool: a refresh lists it, and the registry holds both without a restart.
    world.server.setTools([
      {
        name: "search",
        description: "Search the documentation",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: [] },
      },
      {
        name: "read.page",
        description: "Read one page",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: [] },
      },
    ]);
    const refreshed = await appsOperation(world.host, { op: "refresh-mcp", id });
    expect(refreshed.ok && refreshed.view.mcp[0]?.tools).toEqual(["search", "read.page"]);
    expect(installed()).toEqual([mcpToolName("docs", "search"), "mcp__docs__read_page"]);

    const removed = await appsOperation(world.host, { op: "remove-mcp", id });
    expect(removed.ok && removed.view).toMatchObject({ mcp: [], connectors: [] });
    expect(installed()).toEqual([]);
    expect(await readApps(world.harness, context)).toEqual([]);
  });

  it("does not add a server that does not answer, and keeps no token for it", async () => {
    const world = await openWorkspace();
    const refused = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "docs", url: "https://mcp.docs.example/mcp", token: "wrong-token-123456" },
      by: "ada",
    });
    expect(refused).toMatchObject({ ok: false, status: 400 });
    if (refused.ok) return;
    expect(refused.error).toContain("did not answer as an MCP server");
    const view = await appsOperation(world.host, { op: "view" });
    expect(view.ok && view.view).toMatchObject({ mcp: [], connectors: [] });
  });

  it("runs a command server on the computer behind the bridge, reached only through the computer", async () => {
    const world = await openWorkspace();
    const command = "npx -y @modelcontextprotocol/server-everything";
    const added = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "everything", command },
      by: "ada",
    });
    if (!added.ok) throw new Error(added.error);
    expect(added.view.mcp).toEqual([
      expect.objectContaining({
        name: "everything",
        transport: "command",
        command,
        url: "http://localhost:8700/mcp",
        tools: ["search"],
      }),
    ]);
    // The bridge and its settings are files on the computer; the bridge runs as a server Nimbus keeps.
    const computer = "workspace-1-computer";
    expect(world.sandboxes.text(computer, `/home/user/${MCP_BRIDGE_PATH}`)).toBe(MCP_BRIDGE);
    const launch = world.sandboxes.servers.map((call) => call.command);
    expect(launch).toHaveLength(1);
    expect(launch[0]).toMatch(
      /^node \/home\/user\/.+\/bridge[.]mjs \/home\/user\/\.pi\/mcp\/[\w-]+[.]json$/u,
    );
    const config = launch[0]!.split(" ").at(-1)!;
    expect(JSON.parse(world.sandboxes.text(computer, config)!)).toEqual({ port: 8700, command });
    // Discovery went to the computer's port, never to the internet.
    expect(world.local.seen.map((request) => request.method)).toContain("tools/list");
    expect(world.server.seen).toEqual([]);

    // A bot's call reaches the server on the computer.
    const tool = mcpToolName("everything", "search");
    world.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "everything search" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall(tool, { query: "ports" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Found them.")]),
    ]);
    const settled = await (
      await world.root.submit({ type: "input", content: "Search everything for ports" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect((await world.results(world.root.id)).at(-1)).toEqual({
      name: tool,
      text: "Found 3 pages about ports",
      isError: false,
    });

    // A second command server takes the next port, and a server a bot started is added by its localhost URL.
    const second = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "second", command: "uvx mcp-server-time" },
      by: "ada",
    });
    expect(second.ok && second.view.mcp.map((server) => server.url)).toEqual([
      "http://localhost:8700/mcp",
      "http://localhost:8701/mcp",
    ]);
    const byUrl = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "by-url", url: "http://localhost:8701/mcp" },
      by: "ada",
    });
    expect(byUrl.ok).toBe(true);

    // Removing a command server stops it on the computer; the one added by URL is left running.
    const id = added.view.mcp[0]!.id;
    const removed = await appsOperation(world.host, { op: "remove-mcp", id });
    expect(removed.ok && removed.view.mcp.map((server) => server.name)).toEqual([
      "second",
      "by-url",
    ]);
    expect([...(world.sandboxes.listening.get(computer)?.keys() ?? [])]).toEqual([8701]);
  });

  it("refuses a command that serves nothing, and a localhost URL nothing on the computer answers", async () => {
    const world = await openWorkspace();
    world.sandboxes.serve = () => undefined;
    const silent = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "silent", command: "sleep 100" },
      by: "ada",
    });
    expect(silent).toMatchObject({ ok: false, status: 400 });
    expect(!silent.ok && silent.error).toContain("did not start a server");
    const nobody = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "nobody", url: "http://localhost:9000/mcp" },
      by: "ada",
    });
    expect(nobody).toMatchObject({ ok: false, status: 400 });
    const both = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "both", url: "https://mcp.docs.example/mcp", command: "npx x" },
      by: "ada",
    });
    expect(both).toMatchObject({ ok: false, status: 400 });
    expect(await readApps(world.harness, context)).toEqual([]);
    expect(world.server.seen).toEqual([]);
  });

  it("refuses a server that is not https on a public host", async () => {
    const world = await openWorkspace();
    for (const url of [
      "http://mcp.docs.example/mcp",
      "https://localhost/mcp",
      "https://10.0.0.2/mcp",
    ]) {
      const refused = await appsOperation(world.host, {
        op: "add-mcp",
        input: { name: "docs", url },
        by: "ada",
      });
      expect(refused).toMatchObject({ ok: false, status: 400 });
    }
    expect(world.server.seen).toEqual([]);
  });

  it("enables a server's tools in a bot again at a start, from the list it answered", async () => {
    const world = await openWorkspace();
    await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "docs", url: "https://mcp.docs.example/mcp", token: TOKEN },
      by: "ada",
    });
    // A bot configured afresh, as an older version would leave it, without the server's tools.
    await world.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, world.root.id);
      if (Array.isArray(agent.tools))
        agent.tools = agent.tools.filter((name) => !name.startsWith("mcp__"));
    }, context);
    expect((await world.harness.snapshot(AgentDoc, world.root.id, context))?.tools).not.toContain(
      mcpToolName("docs", "search"),
    );
    const before = world.server.seen.length;
    await syncMcp(world.host);
    expect((await world.harness.snapshot(AgentDoc, world.root.id, context))?.tools).toContain(
      mcpToolName("docs", "search"),
    );
    // The start asked the server nothing: the list is the one kept when the server was added.
    expect(world.server.seen.length).toBe(before);
  });
});

function overlapCommandPortReads(appsHost: AppsHost) {
  const computer = appsHost.computer?.();
  const servers = computer?.servers;
  if (computer === undefined || servers === undefined) throw new Error("A sandbox is needed");
  const bothChecked = Promise.withResolvers<void>();
  let checks = 0;
  const host: AppsHost = {
    ...appsHost,
    computer: () => ({
      ...computer,
      servers: {
        ...servers,
        listening: async (owner) => {
          if (owner !== undefined) return servers.listening(owner);
          checks++;
          if (checks === 2) bothChecked.resolve();
          if (checks <= 2) {
            await bothChecked.promise;
            return [];
          }
          return servers.listening();
        },
      },
    }),
  };
  return { host, servers };
}

it("gives two concurrent command connectors distinct sandbox listeners", async () => {
  const world = await openWorkspace();
  const { host } = overlapCommandPortReads(world.host);
  const add = (name: string, command: string) =>
    appsOperation(host, { op: "add-mcp", input: { name, command }, by: "ada" });
  const added = await Promise.all([
    add("Build Docs", "node first.mjs"),
    add("Build+Docs", "node second.mjs"),
  ]);
  expect(added.every(({ ok }) => ok)).toBe(true);
  const result = await appsOperation(world.host, { op: "view" });
  if (!result.ok) throw new Error(result.error);
  expect(result.view.mcp.map(({ name }) => name).sort()).toEqual(["build-docs", "build-docs-2"]);
  expect(new Set(world.sandboxes.servers.map(({ command }) => command)).size).toBe(2);
  expect(result.view.mcp.map(({ url }) => url).sort()).toEqual([
    "http://localhost:8700/mcp",
    "http://localhost:8701/mcp",
  ]);
});

it("keeps the accepted command bridge alive after rejecting an overlapping duplicate title", async () => {
  const world = await openWorkspace();
  const { host, servers } = overlapCommandPortReads(world.host);
  const add = (name: string, command: string) =>
    appsOperation(host, { op: "add-mcp", input: { name, command }, by: "ada" });
  const added = await Promise.all([
    add("Build Docs", "node first.mjs"),
    add("Build Docs", "node second.mjs"),
  ]);
  expect(added.filter(({ ok }) => ok)).toHaveLength(1);
  expect(added.find(({ ok }) => !ok)).toMatchObject({
    error: "A connector named Build Docs is already added",
  });
  const result = await appsOperation(world.host, { op: "view" });
  if (!result.ok) throw new Error(result.error);
  expect(result.view.mcp.map(({ name }) => name)).toEqual(["build-docs"]);
  expect(await servers.listening()).toContain(Number(new URL(result.view.mcp[0]!.url).port));
});

it("does not treat a foreign listener as the new command bridge", async () => {
  const sandboxes = new MemorySandboxes();
  const computer = sandboxes.provider("bridge-race");
  const foreign = async () => new Response("foreign");
  sandboxes.onWrite = (_id, path) => {
    if (path.endsWith(".json")) sandboxes.listening.set("bridge-race", new Map([[8700, foreign]]));
  };
  await expect(
    startCommandServer(computer, "app_new", "node new.mjs", [], async () => {}),
  ).rejects.toThrow("The command did not start a server");
  const response = await computer.servers!.fetch(8700, new Request("http://localhost:8700/"));
  expect(await response.text()).toBe("foreign");
});

it("refreshes a saved command connector after a reset probe times out", async () => {
  const world = await openWorkspace();
  try {
    const installed = await appsOperation(world.host, {
      op: "add-mcp",
      input: { name: "Delayed", command: "node delayed.mjs" },
      by: "ada",
    });
    if (!installed.ok) throw new Error(installed.error);
    const id = installed.view.mcp[0]!.id;
    const computer = world.host.computer!()!;
    await computer.destroy("reset in a test");
    const mcp = world.host.mcpPort();
    expect(
      await restoreComputer(
        world.harness,
        computer,
        context,
        {
          ...mcp,
          list: async () => {
            throw new Error("The package is still installing");
          },
        },
        (message, error) => {
          throw new Error(message, { cause: error });
        },
        async () => {},
      ),
    ).toEqual({ serversDown: ["Delayed"] });

    const refreshed = await appsOperation(world.host, { op: "refresh-mcp", id });
    expect(refreshed.ok && refreshed.view.mcp[0]?.tools).toEqual(["search"]);
  } finally {
    await world.harness.close(context);
  }
});
