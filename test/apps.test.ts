import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  addConnector,
  addCustomConnector,
  installApp,
  saveTokenAccount,
} from "../src/app-actions.ts";
import {
  appStatus,
  Apps,
  type InstalledApp,
  LegacyConnectors,
  LegacyMcpServers,
  migrateApps,
  readApps,
  serversOf,
  signersOf,
} from "../src/apps.ts";
import { CATALOG, type CatalogEntry, searchCatalog } from "../src/catalog.ts";
import { egressAnswer, readSigners, signersFor, signRequest } from "../src/connectors.ts";
import { secretBox } from "../src/secrets.ts";

const context = BACKGROUND_CONTEXT;

async function open() {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    context,
  );
  return { harness, box: secretBox("test-secrets-key", "workspace-1") };
}

const tool = { name: "search", description: "Search", inputSchema: { type: "object" } };

describe("today's connectors and MCP servers", () => {
  it("become apps in place, keeping each record's id so its sealed token still signs", async () => {
    const { harness, box } = await open();
    const seal = (id: string, token: string) => box.seal(`connector:${id}`, token);
    // What a workspace of the last release keeps: GitHub, an API key from a Secure Form, a server's token, and a
    // server run by a command.
    await harness.commit(async (tx) => {
      const connectors = await tx.doc(LegacyConnectors);
      connectors.connectors.push(
        {
          id: "con_00000000000000a1",
          kind: "github",
          label: "GitHub",
          hosts: ["api.github.com", "uploads.github.com"],
          header: "Authorization",
          prefix: "Bearer ",
          secret: await seal("con_00000000000000a1", "ghp_legacy_0123456789"),
          by: "ada",
          at: 1,
        },
        {
          id: "con_00000000000000a2",
          kind: "http",
          label: "Linear API key",
          hosts: ["api.linear.app"],
          header: "Authorization",
          prefix: "",
          secret: await seal("con_00000000000000a2", "lin_legacy_0123456789"),
          by: "secure form",
          at: 2,
        },
        {
          id: "con_00000000000000a3",
          kind: "http",
          label: "docs MCP",
          hosts: ["mcp.docs.example"],
          header: "Authorization",
          prefix: "Bearer ",
          secret: await seal("con_00000000000000a3", "mcp_legacy_0123456789"),
          by: "ada",
          at: 3,
        },
      );
      const servers = await tx.doc(LegacyMcpServers);
      servers.servers.push(
        {
          id: "mcp_00000000000000b1",
          name: "docs",
          transport: "http",
          url: "https://mcp.docs.example/mcp",
          connectorId: "con_00000000000000a3",
          instructions: "Search first.",
          tools: [tool],
          by: "ada",
          at: 4,
          listedAt: 4,
        },
        {
          id: "mcp_00000000000000b2",
          name: "everything",
          transport: "command",
          url: "http://localhost:8700/mcp",
          command: "npx -y @modelcontextprotocol/server-everything | tee log",
          instructions: "",
          tools: [tool],
          by: "ada",
          at: 5,
          listedAt: 5,
        },
      );
    }, context);

    expect(await migrateApps(harness, context)).toBe(4);
    const apps = await readApps(harness, context);
    expect(apps.map((app) => [app.id, app.title, app.catalog ?? app.custom?.type])).toEqual([
      ["mcp_00000000000000b1", "docs", "remote"],
      ["mcp_00000000000000b2", "everything", "command"],
      ["app_00000000000000a1", "GitHub", "github"],
      ["app_00000000000000a2", "Linear API key", "api"],
    ]);
    // The accounts keep their connectors' ids, and the command its whole line.
    expect(apps.flatMap((app) => app.accounts.map((account) => account.id))).toEqual([
      "con_00000000000000a3",
      "con_00000000000000a1",
      "con_00000000000000a2",
    ]);
    expect(apps[1]?.custom).toMatchObject({
      command: "npx -y @modelcontextprotocol/server-everything | tee log",
    });
    expect(apps.map((app) => appStatus(app, CATALOG))).toEqual(Array(4).fill("connected"));
    // The two documents stay as they were, for a rollback to the release before, and a second start moves nothing.
    expect((await harness.snapshot(LegacyConnectors, context))?.connectors).toHaveLength(3);
    expect((await harness.snapshot(LegacyMcpServers, context))?.servers).toHaveLength(2);
    expect(await migrateApps(harness, context)).toBe(0);
    // A server migrated with its token needs one: with its account removed, it is Needs auth and offers no tools.
    const docs = { ...apps[0]!, accounts: [] };
    expect(appStatus(docs, CATALOG)).toBe("needs-auth");
    expect(serversOf([docs], CATALOG)).toEqual([]);

    // Each token still signs what its connector signed: the old ciphertext opens.
    const signers = await readSigners(harness, context);
    const sign = async (url: string) =>
      (await signRequest(new Request(url), signers, { box })).headers.get("authorization");
    expect(await sign("https://api.github.com/user")).toBe("Bearer ghp_legacy_0123456789");
    expect(await sign("https://api.linear.app/graphql")).toBe("lin_legacy_0123456789");
    // A migrated server's token keeps signing its whole host, as the connector did.
    expect(await sign("https://mcp.docs.example/mcp")).toBe("Bearer mcp_legacy_0123456789");
    expect(await sign("https://mcp.docs.example/other")).toBe("Bearer mcp_legacy_0123456789");
    // The computer's reads too, and git's transport with the GitHub token.
    expect(
      (
        await egressAnswer(
          signers,
          { box },
          "https://github.com/o/r/info/refs?service=git-upload-pack",
          "GET",
        )
      ).signature?.value,
    ).toBe(`Basic ${btoa("x-access-token:ghp_legacy_0123456789")}`);
    expect(serversOf(apps, CATALOG).map((server) => server.name)).toEqual(["docs", "everything"]);
  });
});

describe("signers", () => {
  const app = (overrides: Partial<InstalledApp>): InstalledApp => ({
    id: "app_0000000000000001",
    name: "x",
    title: "X",
    accounts: [],
    tools: [],
    instructions: "",
    listedAt: 0,
    off: [],
    by: "ada",
    at: 1,
    ...overrides,
  });
  const account = (id: string, label = "") => ({
    id,
    label,
    who: "",
    auth: "oauth" as const,
    status: "connected" as const,
    secret: "sealed",
    by: "ada",
    at: 1,
  });
  const atlassian: CatalogEntry = {
    id: "atlassian",
    title: "Atlassian",
    line: "Jira and Confluence",
    category: "Productivity",
    site: "https://atlassian.com",
    accounts: "many",
    verified: "2026-11-21",
    connect: { kind: "mcp", url: "https://mcp.atlassian.com/v2/mcp" },
  };

  it("sign each URL with the most specific scope, so two apps on one host never share a token", () => {
    const apps = [
      // A pasted token for the whole host.
      app({
        id: "app_0000000000000001",
        title: "Host",
        custom: {
          type: "api",
          host: "mcp.atlassian.com",
          header: "Authorization",
          prefix: "Bearer ",
        },
        accounts: [{ ...account("acc_host"), auth: "token" }],
      }),
      // An OAuth token bound to its server's path.
      app({
        id: "app_0000000000000002",
        title: "Atlassian",
        catalog: "atlassian",
        accounts: [account("acc_a")],
      }),
    ];
    const signers = signersOf(apps, [atlassian]);
    const pick = (url: string) => signersFor(signers, new URL(url)).map((each) => each.account);
    expect(pick("https://mcp.atlassian.com/v2/mcp")).toEqual(["acc_a"]);
    expect(pick("https://mcp.atlassian.com/v2/mcp/sse")).toEqual(["acc_a"]);
    expect(pick("https://mcp.atlassian.com/v2/mcpx")).toEqual(["acc_host"]);
    expect(pick("https://mcp.atlassian.com/v1/mcp")).toEqual(["acc_host"]);
    // The configured origin must match, and host-wide credentials stay on the default HTTPS port.
    expect(pick("http://mcp.atlassian.com/v2/mcp")).toEqual([]);
    expect(pick("https://mcp.atlassian.com:8443/v2/mcp")).toEqual([]);
    const customPort = {
      ...atlassian,
      connect: { kind: "mcp" as const, url: "https://mcp.atlassian.com:8443/v2/mcp" },
    };
    const portScoped = signersOf(apps, [customPort]);
    expect(
      signersFor(portScoped, new URL(customPort.connect.url)).map((each) => each.account),
    ).toEqual(["acc_a"]);
    expect(signersFor(portScoped, new URL("https://mcp.atlassian.com:8444/v2/mcp"))).toEqual([]);
  });

  it("pick the account asked for, else the first that works", () => {
    const apps = [
      app({
        catalog: "atlassian",
        accounts: [
          { ...account("acc_work", "work"), status: "disconnected" as const },
          account("acc_home", "home"),
        ],
      }),
    ];
    const signers = signersOf(apps, [atlassian]);
    const url = new URL("https://mcp.atlassian.com/v2/mcp");
    expect(signersFor(signers, url, "acc_work").map((each) => each.account)).toEqual(["acc_work"]);
    expect(signersFor(signers, url).map((each) => each.account)).toEqual(["acc_home"]);
  });

  it("refuse a second token for a host another app's token signs", async () => {
    const { harness, box } = await open();
    await addConnector(
      harness,
      box,
      { kind: "github", credential: "ghp_0123456789abcdef", by: "ada" },
      context,
    );
    await expect(
      addConnector(
        harness,
        box,
        {
          kind: "http",
          label: "Mirror",
          host: "uploads.github.com",
          credential: "x".repeat(20),
          by: "ada",
        },
        context,
      ),
    ).rejects.toThrow(/GitHub already signs requests to uploads.github.com/u);
    expect((await harness.snapshot(Apps, context))?.apps).toHaveLength(1);
  });

  it("refuse a catalog app's token for a host another app's token signs, and let the app replace its own", async () => {
    const { harness, box } = await open();
    await addConnector(
      harness,
      box,
      {
        kind: "http",
        label: "GitHub API",
        host: "api.github.com",
        credential: "x".repeat(20),
        by: "ada",
      },
      context,
    );
    const deps = { harness, box, context };
    const github = await installApp(deps, { catalog: "github", by: "ada" });
    await expect(
      saveTokenAccount(deps, { app: github.id, token: "ghp_0123456789abcdef", by: "ada" }),
    ).rejects.toThrow(/GitHub API already signs requests to api.github.com/u);
    const [api] = await readApps(harness, context);
    const replaced = await saveTokenAccount(deps, {
      app: api!.id,
      token: "y".repeat(20),
      by: "ada",
    });
    expect(replaced.accounts).toHaveLength(1);
  });
});

it("applies the same title limit to remote and custom API connectors", async () => {
  const { harness, box } = await open();
  const title = "a".repeat(60);
  const port = {
    list: async () => ({ tools: [tool], instructions: "" }),
    call: async () => ({ content: [] }),
  };
  const remote = (name: string) =>
    addCustomConnector(
      { harness, box, port, context },
      {
        type: "remote",
        name,
        url: "https://mcp.docs.example/mcp",
        by: "ada",
      },
    );
  const api = (label: string) =>
    addConnector(
      harness,
      box,
      {
        kind: "http",
        label,
        host: "api.docs.example",
        credential: "x".repeat(20),
        by: "ada",
      },
      context,
    );
  try {
    await expect(remote(title + "z")).rejects.toThrow("Name the connector in a few words");
    await expect(api(title + "z")).rejects.toThrow("Name the app in a few words");
    await expect(remote(`  ${title}  `)).resolves.toMatchObject({ title });
    await expect(api(`  ${title}  `)).resolves.toMatchObject({ label: title });
  } finally {
    await harness.close(context);
  }
});

describe("statuses", () => {
  it("are Needs auth until a sign-in, Connected while an account works, and Disconnected when all were refused", () => {
    const entry: CatalogEntry = {
      id: "linear",
      title: "Linear",
      line: "Issues",
      category: "Engineering",
      site: "https://linear.app",
      accounts: "many",
      verified: "2026-11-21",
      connect: { kind: "mcp", url: "https://mcp.linear.app/mcp" },
    };
    const base: InstalledApp = {
      id: "app_0000000000000001",
      name: "linear",
      title: "Linear",
      catalog: "linear",
      accounts: [],
      tools: [tool],
      instructions: "",
      listedAt: 1,
      off: [],
      by: "ada",
      at: 1,
    };
    const signedIn = {
      id: "acc_1",
      label: "",
      who: "",
      auth: "oauth" as const,
      status: "connected" as const,
      secret: "s",
      by: "ada",
      at: 1,
    };
    expect(appStatus(base, [entry])).toBe("needs-auth");
    expect(serversOf([base], [entry])).toEqual([]);
    expect(appStatus({ ...base, accounts: [signedIn] }, [entry])).toBe("connected");
    expect(
      appStatus({ ...base, accounts: [{ ...signedIn, status: "disconnected" }] }, [entry]),
    ).toBe("disconnected");
    // A server that needs no sign-in is Connected once its tools were listed.
    const command: InstalledApp = {
      ...base,
      catalog: undefined as never,
      custom: { type: "command", command: "x", url: "http://localhost:8700/mcp" },
    };
    delete (command as { catalog?: string }).catalog;
    expect(appStatus(command, [entry])).toBe("connected");
    expect(appStatus({ ...command, listedAt: 0 }, [entry])).toBe("needs-auth");
    // A tool turned off is offered to no bot.
    expect(
      serversOf([{ ...base, accounts: [signedIn], off: ["search"] }], [entry])[0]?.tools,
    ).toEqual([]);
  });
});

describe("the catalog", () => {
  it("finds an app the way a person names it", () => {
    expect(searchCatalog(CATALOG, "Add the GitHub app").map((entry) => entry.id)).toEqual([
      "github",
    ]);
    expect(searchCatalog(CATALOG, "slack").map((entry) => entry.id)).toEqual(["slack"]);
    expect(searchCatalog(CATALOG, "add the app")).toEqual([]);
  });

  it("lists only entries a real sign-in proved, with ids that make tool names", () => {
    for (const entry of CATALOG) {
      expect(entry.verified).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(entry.id).toMatch(/^[a-z][a-z0-9-]{0,19}$/u);
    }
  });
});

it("gives overlapping MCP adds with the same normalized name distinct tool prefixes", async () => {
  const { harness, box } = await open();
  const port = {
    async list() {
      return { instructions: "", tools: [tool] };
    },
    async call() {
      throw new Error("This case only lists tools");
    },
  };
  const add = (name: string, host: string) =>
    addCustomConnector(
      { harness, box, context, port },
      { type: "remote", name, url: `https://${host}/mcp`, by: "ada" },
    );
  try {
    await Promise.all([add("Docs Server", "docs.example"), add("Docs+Server", "other.example")]);
    expect((await readApps(harness, context)).map((app) => app.name).sort()).toEqual([
      "docs-server",
      "docs-server-2",
    ]);
  } finally {
    await harness.close(context);
  }
});

it("allocates different names to overlapping API connector adds", async () => {
  const { harness, box } = await open();
  const add = (label: string, host: string) =>
    addConnector(
      harness,
      box,
      { kind: "http", label, host, credential: "test-token-0123456789", by: "ada" },
      context,
    );
  try {
    await Promise.all([add("Docs API", "docs.example"), add("Docs+API", "other.example")]);
    expect((await readApps(harness, context)).map((app) => app.name).sort()).toEqual([
      "docs-api",
      "docs-api-2",
    ]);
  } finally {
    await harness.close(context);
  }
});
