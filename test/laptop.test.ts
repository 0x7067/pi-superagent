import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type Conversation, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { env as bindings, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRule } from "../src/approval-rules.ts";
import { ApprovalRules, parkedApprovals } from "../src/approvals.ts";
import { createAgent } from "../src/chat.ts";
import { enableTools } from "../src/mcp.ts";
import worker from "../src/index.ts";
import type { Laptops } from "../src/laptop/hub.ts";
import { LAPTOP_PROTOCOL, type LaptopMachine } from "../src/laptop/protocol.ts";
import { LAPTOP_RULE } from "../src/laptop/tools.ts";
import type { SandboxPort } from "../src/sandbox/port.ts";
import type { Session } from "../src/session.ts";
import { Subagents } from "../src/subagents.ts";
import { workspaceSessionName, type WorkspaceId } from "../src/workspaces.ts";
import { accessIssuer } from "./access.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

// The laptop connector (src/laptop/): a person's own machine, dialed in with a device token, is a computer the
// workspace's bots use by name. Every call asks first unless a rule allows it, reads included; a machine that is not
// connected answers at once; nothing of the workspace's environment reaches it; and subagents never get it.

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const NOW = 1_800_000_000_000;
const HOME = "/Users/ada";

const machine = (name: string): LaptopMachine => ({
  name,
  os: "macOS 15.1 (arm64)",
  shell: "/bin/zsh",
  home: HOME,
  connectedAt: NOW,
});

/** Machines as the Session's hub lists them, each one a sandbox in memory that records what reached it. */
class Machines implements Laptops {
  connected: LaptopMachine[] = [];
  readonly sandboxes = new MemorySandboxes();
  /** Every file operation that reached a machine, as `<machine> <op> <path>`. */
  readonly touched: string[] = [];

  machines(): readonly LaptopMachine[] {
    return this.connected;
  }

  port(name: string): SandboxPort | undefined {
    if (!this.connected.some((each) => each.name === name)) return undefined;
    const port = this.sandboxes.provider(name);
    const touch = (op: string, path: string) => this.touched.push(`${name} ${op} ${path}`);
    return {
      ...port,
      root: HOME,
      readBytes: (path) => (touch("read", path), port.readBytes(path)),
      stat: (path) => (touch("stat", path), port.stat(path)),
      write: (path, content) => (touch("write", path), port.write(path, content)),
    };
  }
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);

const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** A workspace whose main agent's model answers by `route`, with the cloud computer and these machines. */
async function openWorkspace(
  laptops: Machines,
  route: (
    last: { role: string; text: string },
    messages: readonly Message[],
  ) => ReturnType<typeof say>,
) {
  const faux = fauxProvider();
  const step: FauxResponseStep = (request) => {
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    return route({ role: last.role, text: textOf(last) }, request.messages);
  };
  faux.setResponses(Array.from({ length: 40 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const cloud = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: cloud.provider,
    laptops,
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const main = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  return { harness, main, cloud };
}

const allow = (harness: Harness, rule: Omit<ApprovalRule, "id" | "at" | "effect" | "when">) =>
  harness.commit(async (tx) => {
    const state = await tx.doc(ApprovalRules);
    state.rules.push({ id: "1", effect: "allow", when: "the person allowed it", at: NOW, ...rule });
    state.next = 2;
  }, context);

const parked = (harness: Harness, main: Conversation) =>
  harness.commit((tx) => parkedApprovals(tx, main.id), context);

/** Resolves with the conversation's parked calls once there is one, looking again at each commit. */
async function parkedIn(harness: Harness, main: Conversation) {
  for (;;) {
    const next = new Promise<void>((resolve) => {
      const observation = harness.observeCommits({
        advance: () => {
          observation.detach();
          resolve();
        },
        end: () => resolve(),
      });
    });
    const found = await parked(harness, main);
    if (found.length > 0) return found;
    await next;
  }
}

/** Sends a message and waits for its turn to end. */
async function settle(main: Conversation, content: string): Promise<void> {
  const settled = await (await main.submit({ type: "input", content }, context)).wait(context);
  expect(settled.status).toBe("done");
}

/** The text of the conversation's tool results, oldest first. */
async function toolResults(harness: Harness, main: Conversation): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: main.id, order: "ascending" }, 200),
    context,
  );
  return page.items
    .filter((entry) => entry.kind === "pi.tool-result")
    .map((entry) => textOf((entry.model as Message[] | undefined)?.[0]));
}

/** The newest description of `tool` the model was given in `messages`. */
const declared = (messages: readonly Message[], tool: string): string | undefined =>
  messages
    .flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
    .findLast(({ name }) => name === tool)?.description;

describe("a bot on the person's laptop", () => {
  it("asks before it reads a file there, and a rule for that path lets the read run", async () => {
    const laptops = new Machines();
    laptops.connected = [machine("ada-mbp")];
    laptops.sandboxes.files.set(
      "ada-mbp",
      new Map([[`${HOME}/notes.txt`, new TextEncoder().encode("ship it\n")]]),
    );
    const read = { machine: "ada-mbp", path: "~/notes.txt" };
    const asked = await openWorkspace(laptops, ({ role, text }) =>
      role === "toolResult"
        ? say(`Read: ${text}`)
        : text === "Read my notes"
          ? call("laptop_read", read)
          : say("?"),
    );
    await asked.main.submit({ type: "input", content: "Read my notes" }, context);
    const [card] = await parkedIn(asked.harness, asked.main);
    expect(card?.card).toMatchObject({
      kind: "action",
      tool: "laptop_read",
      target: `${HOME}/notes.txt`,
      title: `Read ${HOME}/notes.txt on ada-mbp`,
    });
    // A read is the whole machine's reach: nothing was read before the person answers.
    expect(laptops.touched).toEqual([]);
    await asked.harness.close(context);

    const allowed = await openWorkspace(laptops, ({ role, text }) =>
      role === "toolResult"
        ? say(`Read: ${text}`)
        : text === "Read my notes"
          ? call("laptop_read", read)
          : say("?"),
    );
    await allow(allowed.harness, { tool: "laptop_read", target: `${HOME}/notes.txt` });
    await settle(allowed.main, "Read my notes");
    expect(await parked(allowed.harness, allowed.main)).toEqual([]);
    expect(laptops.touched).toContain(`ada-mbp read ${HOME}/notes.txt`);
    expect((await toolResults(allowed.harness, allowed.main)).join("\n")).toContain("ship it");
    await allowed.harness.close(context);
  });

  it("asks before it runs a command there, and the command an Allow rule names runs in the home folder", async () => {
    const laptops = new Machines();
    laptops.connected = [machine("ada-mbp")];
    const command = { machine: "ada-mbp", command: "gh auth status" };
    const route = ({ role, text }: { role: string; text: string }) =>
      role === "toolResult"
        ? say("Checked.")
        : text.startsWith("Check")
          ? call("laptop_bash", command)
          : say("?");
    const asked = await openWorkspace(laptops, route);
    await asked.main.submit({ type: "input", content: "Check my GitHub sign-in" }, context);
    const [card] = await parkedIn(asked.harness, asked.main);
    expect(card?.card).toMatchObject({
      tool: "laptop_bash",
      target: "gh auth status",
      title: "Run on ada-mbp: gh auth status",
    });
    expect(laptops.sandboxes.calls).toEqual([]);
    await asked.harness.close(context);

    const world = await openWorkspace(laptops, route);
    await allow(world.harness, { tool: "laptop_bash", target: "gh auth status" });
    await settle(world.main, "Check my GitHub sign-in");
    expect(await parked(world.harness, world.main)).toEqual([]);
    const ran = laptops.sandboxes.calls.filter(({ command }) => command.includes("gh auth status"));
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ sandboxId: "ada-mbp", cwd: HOME });
    // The machine's own logins and environment: the workspace sets no variable of a command there.
    expect(Object.keys(ran[0]!.env ?? {})).toEqual([]);
    // The cloud computer ran none of it.
    expect(world.cloud.calls.filter(({ command }) => command.includes("gh auth status"))).toEqual(
      [],
    );
    await world.harness.close(context);
  });

  it("keeps the command intact while the approval title ends before a split emoji", async () => {
    const laptops = new Machines();
    laptops.connected = [machine("ada-mbp")];
    const prefix = ": " + "x".repeat(76);
    const command = prefix + "😀 tail\n: second line";
    const { main, harness } = await openWorkspace(laptops, () =>
      call("laptop_bash", { machine: "ada-mbp", command }),
    );
    try {
      await main.submit({ type: "input", content: "Preview a long command" }, context);
      const [approval] = await parkedIn(harness, main);
      expect(approval?.card).toMatchObject({
        target: command,
        title: `Run on ada-mbp: ${prefix}…`,
        inputs: [
          { label: "Machine", value: "ada-mbp" },
          { label: "Command", value: command },
        ],
      });
      expect(laptops.sandboxes.calls).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("gets the offline line at once for a machine that is not connected, and nobody is asked", async () => {
    const laptops = new Machines();
    laptops.connected = [machine("studio")];
    const world = await openWorkspace(laptops, ({ role, text }) =>
      role === "toolResult"
        ? say("ada-mbp is offline; I did the rest on the cloud computer.")
        : text.startsWith("Build")
          ? call("laptop_bash", { machine: "ada-mbp", command: "make" })
          : say("?"),
    );
    const settled = await (
      await world.main.submit({ type: "input", content: "Build it on my laptop" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(await parked(world.harness, world.main)).toEqual([]);
    const [result] = await toolResults(world.harness, world.main);
    expect(result).toContain("ada-mbp is offline, so nothing ran there");
    expect(result).toContain("Connected now: studio.");
    expect(laptops.sandboxes.calls).toEqual([]);
    await world.harness.close(context);
  });

  it("lists the connected machines and the rule in the tools' description, as they are at each request", async () => {
    const laptops = new Machines();
    const seen: (string | undefined)[] = [];
    const world = await openWorkspace(laptops, (_last, messages) => {
      seen.push(declared(messages, "laptop_bash"));
      return say("Noted.");
    });
    await (await world.main.submit({ type: "input", content: "Hello" }, context)).wait(context);
    laptops.connected = [machine("ada-mbp")];
    await (
      await world.main.submit({ type: "input", content: "Hello again" }, context)
    ).wait(context);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain(LAPTOP_RULE);
    expect(seen[0]).toContain("No machine is connected now.");
    expect(seen[1]).toContain(
      `Connected now: ada-mbp (macOS 15.1 (arm64); shell /bin/zsh; home ${HOME}).`,
    );
    await world.harness.close(context);
  });

  it("re-declares only the laptop tools when a machine connects or leaves", async () => {
    const laptops = new Machines();
    const redeclared: string[][] = [];
    const world = await openWorkspace(laptops, (_last, messages) => {
      const newest = messages.findLast(
        (message) => message.role === "system" && (message.toolsAdded?.length ?? 0) > 0,
      );
      redeclared.push(
        newest?.role === "system" ? (newest.toolsAdded ?? []).map(({ name }) => name) : [],
      );
      return say("Noted.");
    });
    await (await world.main.submit({ type: "input", content: "Hello" }, context)).wait(context);
    laptops.connected = [machine("ada-mbp")];
    await (await world.main.submit({ type: "input", content: "Again" }, context)).wait(context);
    laptops.connected = [];
    await (await world.main.submit({ type: "input", content: "Once more" }, context)).wait(context);
    const laptopTools = ["laptop_bash", "laptop_edit", "laptop_read", "laptop_write"];
    expect(redeclared).toHaveLength(3);
    // The first request declares every tool; each change of the machines only the four whose description lists them.
    expect(redeclared[0]).toEqual(expect.arrayContaining([...laptopTools, "reply"]));
    expect(redeclared[1]?.toSorted()).toEqual(laptopTools);
    expect(redeclared[2]?.toSorted()).toEqual(laptopTools);
    await world.harness.close(context);
  });

  it("keeps the laptop tools last when a tool is enabled for a bot later", async () => {
    const world = await openWorkspace(new Machines(), () => say("Noted."));
    await (await world.main.submit({ type: "input", content: "Hello" }, context)).wait(context);
    // As an MCP server added later, or an extension a bot's person approved, enables its tools in the stored agent.
    await world.harness.commit((tx) => enableTools(tx, world.main.id, ["acme_lookup"]), context);
    const tools = (await world.harness.snapshot(AgentDoc, world.main.id, context))!
      .tools as string[];
    expect(tools.slice(-5)).toEqual([
      "acme_lookup",
      "laptop_bash",
      "laptop_read",
      "laptop_write",
      "laptop_edit",
    ]);
    await world.harness.close(context);
  });

  it("is the main agent's, never a subagent's", async () => {
    const laptops = new Machines();
    laptops.connected = [machine("ada-mbp")];
    const world = await openWorkspace(laptops, ({ role, text }) => {
      if (text === "Delegate") return call("subagent_spawn", { task: "Look around" });
      if (text === "Look around") return call("laptop_bash", { machine: "ada-mbp", command: "ls" });
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Started.");
      return say("Done.");
    });
    await (await world.main.submit({ type: "input", content: "Delegate" }, context)).wait(context);
    await drain(world.harness);
    const mainTools = (await world.main.agent(context)).tools.map(({ name }) => name);
    expect(mainTools).toEqual(
      expect.arrayContaining(["laptop_bash", "laptop_read", "laptop_write", "laptop_edit"]),
    );
    const record = (await world.harness.snapshot(Subagents, world.main.id, context))?.agents.sa1;
    expect(record).toBeDefined();
    const child = await world.harness.conversation(record!.conversationId, context);
    const childTools = (await child!.agent(context)).tools.map(({ name }) => name);
    expect(childTools.filter((name) => name.startsWith("laptop_"))).toEqual([]);
    // Its attempt reached no machine.
    expect(laptops.sandboxes.calls).toEqual([]);
    await world.harness.close(context);
  });
});

// The machine's side, over the Worker: a device token opens the socket, the machine says hello, and the Session sends it
// operations and nothing else.

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag";
const ORIGIN = "https://agent.example";
const served = {
  ...bindings,
  AUTH: "",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  ADMIN_TOKEN: "admin",
  PERSON_TOKEN_SECRET: "person-secret",
  GITHUB_REPO: "",
};
const fetchWorker = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(ORIGIN + path, init), served as Parameters<typeof worker.fetch>[1]);

type Frame = Record<string, unknown>;

describe("a machine's socket", () => {
  let access: Record<string, string>;
  let workspace: WorkspaceId;
  let token: string;

  beforeEach(async () => {
    const { sign, certs } = await accessIssuer(TEAM);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/cdn-cgi/access/certs")
        ? certs(input, init)
        : Response.json({ error: { message: "no network in tests" } }, { status: 400 }),
    );
    access = {
      "Cf-Access-Jwt-Assertion": await sign({
        iss: `https://${TEAM}`,
        aud: [AUD],
        // 2100-01-01: the sign-in stays good for as long as the test runs.
        exp: 4_102_444_800,
        email: `${uniqueName("person")}@example.com`,
      }),
      Origin: ORIGIN,
    };
    const made = await fetchWorker("/api/workspaces", {
      method: "POST",
      headers: access,
      body: JSON.stringify({ name: "Laptop check" }),
    });
    if (made.status !== 200) throw new Error(`The workspace was not made: ${made.status}`);
    workspace = ((await made.json()) as { workspace: { id: WorkspaceId } }).workspace.id;
    const minted = await fetchWorker("/api/tokens", { method: "POST", headers: access });
    token = ((await minted.json()) as { token: string }).token;
  });
  afterEach(() => vi.unstubAllGlobals());

  const path = () => `/api/workspaces/${workspace}/sessions/repo/laptop`;
  // These tests inspect the object inside workerd. They only need its address from the RPC stub.
  const session = (): DurableObjectStub =>
    bindings.SESSIONS.getByName(workspaceSessionName(workspace));

  /** The machine's end of a socket it opened: the frames it got, and a way to answer each call. */
  async function dial(answer: (frame: Frame) => unknown = () => null, origin = ORIGIN) {
    const response = await worker.fetch(
      new Request(origin + path(), {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
      }),
      served as Parameters<typeof worker.fetch>[1],
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const frames: Frame[] = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.addEventListener("close", (event) =>
        resolve({ code: event.code, reason: event.reason }),
      ),
    );
    const welcomed = new Promise<Frame>((resolve) =>
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Frame;
        frames.push(frame);
        if (frame.type === "welcome") resolve(frame);
        if (frame.type === "call") {
          const value = answer(frame);
          if (value !== undefined)
            socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value }));
        }
      }),
    );
    socket.accept();
    return { socket, frames, closed, welcomed };
  }

  const hello = (name: string, version = LAPTOP_PROTOCOL) =>
    JSON.stringify({
      type: "hello",
      version,
      name,
      os: "macOS 15.1 (arm64)",
      shell: "/bin/zsh",
      home: HOME,
    });

  it("is a device token's alone, and only as a WebSocket", async () => {
    const signedIn = await fetchWorker(path(), { headers: { ...access, Upgrade: "websocket" } });
    expect(signedIn.status).toBe(403);
    const plain = await fetchWorker(path(), { headers: { Authorization: `Bearer ${token}` } });
    expect(plain.status).toBe(426);
  });

  it("lists the machine once it says hello, and sends a command without any of the workspace's environment", async () => {
    const machine = await dial((frame) =>
      frame.op === "exec" ? { exitCode: 0, stdout: "Logged in\n", stderr: "" } : null,
    );
    machine.socket.send(hello("ada-mbp"));
    expect(await machine.welcomed).toEqual({ type: "welcome", name: "ada-mbp" });

    const result = await runInDurableObject(session(), async (instance: Session) => {
      expect(instance.laptops.machines()).toEqual([
        expect.objectContaining({
          name: "ada-mbp",
          os: "macOS 15.1 (arm64)",
          shell: "/bin/zsh",
          home: HOME,
        }),
      ]);
      const port = instance.laptops.port("ada-mbp")!;
      // The cloud computer's environment, were a caller to pass one: a laptop never gets it.
      return port.exec("gh auth status", {
        env: { GH_TOKEN: "ghs_workspace_secret" },
        timeoutMs: 5_000,
      });
    });
    expect(result).toEqual({ exitCode: 0, stdout: "Logged in\n", stderr: "" });
    const calls = machine.frames.filter((frame) => frame.type === "call");
    expect(calls).toEqual([
      {
        type: "call",
        id: expect.any(String),
        op: "exec",
        command: "gh auth status",
        cwd: HOME,
        timeoutMs: 5_000,
      },
    ]);
    expect(JSON.stringify(machine.frames)).not.toContain("ghs_workspace_secret");
    machine.socket.close(1000, "test complete");
  });

  it("is offline as soon as its socket closes: its pending call fails, and the list drops it", async () => {
    const machine = await dial(() => undefined);
    machine.socket.send(hello("ada-mbp"));
    await machine.welcomed;
    const failure = runInDurableObject(session(), (instance: Session) =>
      instance.laptops
        .port("ada-mbp")!
        .exec("sleep 100")
        .then(
          () => "answered",
          (error: unknown) => String(error),
        ),
    );
    await vi.waitFor(() =>
      expect(machine.frames.some((frame) => frame.type === "call")).toBe(true),
    );
    machine.socket.close(1001, "lid closed");
    expect(await failure).toContain("ada-mbp is offline");
    await vi.waitFor(async () =>
      expect(
        await runInDurableObject(session(), (instance: Session) => instance.laptops.machines()),
      ).toEqual([]),
    );
  });

  it("keeps the newest connector of a name, and refuses the one it replaced so that one does not dial back", async () => {
    const first = await dial();
    first.socket.send(hello("ada-mbp"));
    await first.welcomed;
    const second = await dial();
    second.socket.send(hello("ada-mbp"));
    await second.welcomed;
    expect(await first.closed).toEqual({
      code: 1008,
      reason: "Another connector took this machine's name: start this one with --name",
    });
    expect(
      await runInDurableObject(session(), (instance: Session) =>
        instance.laptops.machines().map(({ name }) => name),
      ),
    ).toEqual(["ada-mbp"]);
    second.socket.close(1000, "test complete");
  });

  it("leaves the address links are made on alone when a machine dials in over a forward of its own", async () => {
    const machine = await dial(() => null, "http://localhost:8798");
    machine.socket.send(hello("ada-mbp"));
    await machine.welcomed;
    expect(
      await runInDurableObject(session(), (_instance: Session, state) =>
        state.storage.get<string>("public-origin"),
      ),
    ).not.toBe("http://localhost:8798");
    machine.socket.close(1000, "test complete");
  });

  it("refuses a connector of another protocol with a line that names both", async () => {
    const machine = await dial();
    machine.socket.send(hello("ada-mbp", LAPTOP_PROTOCOL + 1));
    expect(await machine.closed).toEqual({
      code: 1008,
      reason: `This workspace speaks laptop protocol ${LAPTOP_PROTOCOL}, the connector ${LAPTOP_PROTOCOL + 1}: update the connector`,
    });
  });
});
