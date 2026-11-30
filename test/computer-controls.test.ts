import type { McpServer } from "../src/apps.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { ComputerControls, parseBiggest, parseDf } from "../src/computer.ts";
import { computerId } from "../src/workspaces.ts";
import { DISK_FULL_PERCENT } from "../src/computer-disk.ts";
import { MCP_BRIDGE_PATH, type McpPort, relaunchCommandServers } from "../src/mcp.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { restoreComputer } from "../src/computer-restore.ts";
import { SkillLibrary, skillPath } from "../src/skills.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOME = "/home/user";

/** What a Nimbus computer answered `df -k /` and the notice's `du` with, run on @nimbus-sh/core 0.28.0. */
const NIMBUS_DF = `Filesystem     1K-blocks  Used Available Use% Mounted on
nimbus           9765625   500   9667469   1% /
`;
const NIMBUS_DU = `1954\t/home/user/project
2930\t/home/user/videos
4885\t/home/user
4885\t/home
1465\t/tmp/big.log
1465\t/tmp
6352\t/
`;

/** `df -k /` of a 10 GB computer with this share of it taken. */
const dfAt = (percent: number): string => {
  const size = 9_765_625;
  const available = Math.round(size * (1 - percent / 100));
  return `Filesystem     1K-blocks  Used Available Use% Mounted on\nnimbus           ${size} ${size - available} ${available} ${percent}% /\n`;
};

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/**
 * A workspace whose computer reports the disk `percent` says and the listing above, whose model answers each turn, and
 * whose bots used the computer whenever `used` says so.
 */
async function openWorkspace(script: FauxResponseStep[] = []) {
  let harness: Harness | undefined;
  const state = { percent: 10, used: true };
  const faux = fauxProvider();
  faux.setResponses([
    ...script,
    ...Array.from({ length: 50 }, () => fauxAssistantMessage([fauxText("Noted.")])),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  sandboxes.run = ({ command }) => ({
    exitCode: 0,
    stdout: command.startsWith("df ")
      ? dfAt(state.percent)
      : command.startsWith("du ")
        ? NIMBUS_DU
        : "ok\n",
    stderr: "",
  });
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "computer-test",
    sandboxes: sandboxes.provider,
    harness: () => harness,
    computerUse: {
      mark: () => {
        state.used = true;
      },
      take: async () => {
        const used = state.used;
        state.used = false;
        return used;
      },
    },
  });
  const session = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: () => NOW },
    context,
  );
  harness = session;
  const main = await session.root(context);
  const computer = () => sandboxes.provider(computerId("computer-test"));
  return {
    session,
    main,
    sandboxes,
    computer,
    state,
    /** One look of the supervisor, and the turn it woke, if any, run to its end. */
    async look(now: number) {
      const outcome = await agent.supervisor.supervise(session, now, context);
      await drain(session);
      return outcome;
    },
    /** The text of the main conversation's user lines, oldest first. */
    async heard(): Promise<string[]> {
      const page = await session.commit(
        (tx) => tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 200),
        context,
      );
      return page.items
        .toReversed()
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "user")
        .map(textOf);
    },
    close: () => session.close(context),
  };
}

describe("the computer's disk", () => {
  it("reads what Nimbus's df reports: the size, less what is still available", () => {
    const disk = parseDf(NIMBUS_DF);
    expect(disk.total).toBe(9_765_625 * 1024);
    expect(disk.used).toBe((9_765_625 - 9_667_469) * 1024);
    expect(() => parseDf("df: no file systems processed\n")).toThrow();
  });

  it("names the biggest files and folders, never a folder only because it holds them", () => {
    expect(parseBiggest(NIMBUS_DU)).toEqual([
      { path: "/home/user/videos", bytes: 2930 * 1024 },
      { path: "/home/user/project", bytes: 1954 * 1024 },
      { path: "/tmp/big.log", bytes: 1465 * 1024 },
    ]);
    expect(parseBiggest(NIMBUS_DU, 1)).toEqual([{ path: "/home/user/videos", bytes: 2930 * 1024 }]);
  });
});

describe("Recover and Reset of the computer", () => {
  it("Recover ends the commands running on the computer and keeps every file", async () => {
    const sandboxes = new MemorySandboxes();
    const computer = sandboxes.provider(computerId("w"));
    sandboxes.run = ({ command }) =>
      command === "sleep 1000"
        ? new Promise(() => {})
        : { exitCode: 0, stdout: "done\n", stderr: "" };
    await computer.write(`${HOME}/notes/plan.md`, "Ship the bots.\n");
    await computer.runs!.start("stuck", "sleep 1000");
    await computer.runs!.start("finished", "echo done");

    const outcome = await new ComputerControls(() => computer).recover();

    expect(outcome).toEqual({ ok: true, ended: 1 });
    // The stuck command stops without a result, where the bot that waits on it reads that its sandbox stopped it.
    expect((await computer.runs!.result("stuck")).status).toBe("lost");
    expect((await computer.runs!.result("finished")).status).toBe("done");
    expect(sandboxes.text(computerId("w"), `${HOME}/notes/plan.md`)).toBe("Ship the bots.\n");
    expect(sandboxes.destroyed).toEqual([]);
  });

  it("Reset erases the computer, files and commands, and leaves every conversation as it was", async () => {
    const workspace = await openWorkspace();
    try {
      const computer = workspace.computer();
      await computer.write(`${HOME}/notes/plan.md`, "Ship the bots.\n");
      await (
        await workspace.main.submit({ type: "input", content: "Remember the plan." }, context)
      ).wait(context);
      const chat = await workspace.session.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await (await chat.submit({ type: "input", content: "And the trip." }, context)).wait(context);
      const before = await workspace.session.commit(
        async (tx) => ({
          main: (await tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 200)).items.length,
          chat: (await tx.scanEntries({ conversationId: chat.id }, 200)).items.length,
        }),
        context,
      );

      const outcome = await new ComputerControls(() => computer).reset("reset in a test");

      expect(outcome).toEqual({ ok: true });
      expect(workspace.sandboxes.destroyed).toEqual([computerId("computer-test")]);
      expect(workspace.sandboxes.text(computerId("computer-test"), `${HOME}/notes/plan.md`)).toBe(
        undefined,
      );
      const after = await workspace.session.commit(
        async (tx) => ({
          main: (await tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 200)).items.length,
          chat: (await tx.scanEntries({ conversationId: chat.id }, 200)).items.length,
        }),
        context,
      );
      expect(after).toEqual(before);
      expect(await workspace.heard()).toContain("Remember the plan.");
      // The computer starts empty and works on its next use.
      await computer.write(`${HOME}/again.md`, "Back.\n");
      expect(workspace.sandboxes.text(computerId("computer-test"), `${HOME}/again.md`)).toBe(
        "Back.\n",
      );
    } finally {
      await workspace.close();
    }
  });

  /** A bot's save of `weekly-summary` with these instructions, as the model calls the tool, and its answer. */
  const saving = (instructions: string): FauxResponseStep[] => [
    fauxAssistantMessage(
      [
        fauxToolCall("save_skill", {
          name: "weekly-summary",
          description: `Summarize the week: ${instructions}`,
          instructions,
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText("Saved.")]),
  ];
  const skillFileOn = (workspace: Awaited<ReturnType<typeof openWorkspace>>) =>
    workspace.sandboxes.text(computerId("computer-test"), `${HOME}/${skillPath("weekly-summary")}`);
  const listed = async (workspace: Awaited<ReturnType<typeof openWorkspace>>) =>
    (await workspace.session.snapshot(SkillLibrary, context))?.skills.map(
      ({ name, description }) => `${name}: ${description}`,
    );
  /** No MCP server is added in these workspaces, so nothing is asked for its tools. */
  const noServers: McpPort = {
    list: async () => {
      throw new Error("no MCP server was added");
    },
    call: async () => {
      throw new Error("no MCP server was added");
    },
  };
  /** The Session's own controls: a reset puts back what the session keeps of the computer. */
  const controlsOf = (workspace: Awaited<ReturnType<typeof openWorkspace>>) =>
    new ComputerControls(workspace.computer, (erased) =>
      restoreComputer(workspace.session, erased, context, noServers, (what, error) => {
        throw new Error(`${what}: ${String(error)}`);
      }),
    );
  const ask = async (conversation: Conversation, content: string) =>
    (await conversation.submit({ type: "input", content }, context)).wait(context);

  it("Reset writes the skills back from what the session saved, so the library and its files agree", async () => {
    const workspace = await openWorkspace(saving("List what shipped."));
    try {
      await ask(workspace.main, "Save that as a skill.");
      const saved = skillFileOn(workspace);
      expect(saved).toContain("List what shipped.");

      expect(await controlsOf(workspace).reset("reset in a test")).toEqual({ ok: true });

      expect(workspace.sandboxes.destroyed).toEqual([computerId("computer-test")]);
      expect(skillFileOn(workspace)).toBe(saved);
      expect(await listed(workspace)).toEqual([
        "weekly-summary: Summarize the week: List what shipped.",
      ]);
    } finally {
      await workspace.close();
    }
  });

  it("Reset leaves a skill on the save a bot made while it wrote the skills back", async () => {
    const workspace = await openWorkspace([...saving("Version A."), ...saving("Version B.")]);
    try {
      await ask(workspace.main, "Save that as a skill.");
      // The reset's write of version A is held until a bot saved version B in another chat.
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = () => {};
      const reached = new Promise<void>((resolve) => {
        holding = resolve;
      });
      workspace.sandboxes.onWrite = async (_id, path, content) => {
        if (path.endsWith(skillPath("weekly-summary")) && content.includes("Version A.")) {
          workspace.sandboxes.onWrite = undefined;
          holding();
          await held;
        }
      };
      const reset = controlsOf(workspace).reset("reset in a test");
      // Only once the reset is writing version A does the bot save version B.
      await reached;
      const chat = await workspace.session.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await ask(chat, "Save the new version.");
      release();
      expect(await reset).toEqual({ ok: true });

      expect(skillFileOn(workspace)).toContain("Version B.");
      expect(await listed(workspace)).toEqual(["weekly-summary: Summarize the week: Version B."]);
    } finally {
      await workspace.close();
    }
  });

  it("Reset writes a save whose write had failed, and lists it with the file it wrote", async () => {
    const workspace = await openWorkspace([...saving("Version A."), ...saving("Version B.")]);
    try {
      await ask(workspace.main, "Save that as a skill.");
      // The disk refuses version B: the save says so, and the library still describes version A.
      workspace.sandboxes.onWrite = (_id, path, content) => {
        if (path.endsWith(skillPath("weekly-summary")) && content.includes("Version B."))
          throw new Error("ENOSPC: the disk is full");
      };
      await ask(workspace.main, "Save the new version.");
      expect(skillFileOn(workspace)).toContain("Version A.");
      expect(await listed(workspace)).toEqual(["weekly-summary: Summarize the week: Version A."]);
      workspace.sandboxes.onWrite = undefined;

      expect(await controlsOf(workspace).reset("reset in a test")).toEqual({ ok: true });

      // The file and the entry are the same save again.
      expect(skillFileOn(workspace)).toContain("Version B.");
      expect(await listed(workspace)).toEqual(["weekly-summary: Summarize the week: Version B."]);
    } finally {
      await workspace.close();
    }
  });

  it("Reset names a saved skill it could not write back, and still finishes", async () => {
    const workspace = await openWorkspace(saving("Version A."));
    try {
      await ask(workspace.main, "Save that as a skill.");
      workspace.sandboxes.onWrite = (_id, path) => {
        if (path.endsWith(skillPath("weekly-summary"))) throw new Error("EIO: the write failed");
      };

      expect(await controlsOf(workspace).reset("reset in a test")).toEqual({
        ok: true,
        unrestored: ["weekly-summary"],
      });
      expect(skillFileOn(workspace)).toBe(undefined);
    } finally {
      await workspace.close();
    }
  });

  it("refuses a second Recover or Reset while one is running, and takes one again once it is done", async () => {
    const sandboxes = new MemorySandboxes();
    const computer = sandboxes.provider(computerId("w"));
    let release = () => {};
    sandboxes.onRecover = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const controls = new ComputerControls(() => computer);

    const first = controls.recover();
    // The recovery is under way; Settings shows it, and neither a reset nor another recovery starts.
    await Promise.resolve();
    expect(controls.running).toBe("recover");
    expect((await controls.view()).running).toBe("recover");
    const refused = await controls.reset("reset in a test");
    expect(refused).toMatchObject({ ok: false, busy: true });
    expect(await controls.recover()).toMatchObject({ ok: false, busy: true });
    expect(sandboxes.destroyed).toEqual([]);

    release();
    expect(await first).toEqual({ ok: true, ended: 0 });
    sandboxes.onRecover = undefined;
    expect(await controls.reset("reset in a test")).toEqual({ ok: true });
    expect(sandboxes.destroyed).toEqual([computerId("w")]);
  });

  it("answers a computer that cannot be reached with its error, and changes nothing", async () => {
    const sandboxes = new MemorySandboxes();
    const computer = sandboxes.provider(computerId("w"));
    const unreachable = {
      ...computer,
      destroy: async () => {
        throw new Error("Nimbus is not available");
      },
      exec: async () => {
        throw new Error("Nimbus is not available");
      },
    };
    const controls = new ComputerControls(() => unreachable);
    expect(await controls.reset("reset in a test")).toEqual({
      ok: false,
      error: "Nimbus is not available",
    });
    expect((await controls.view()).error).toContain("Nimbus is not available");
    expect(controls.running).toBe(undefined);
  });

  it("returns a computer error even when the rejection has no string conversion", async () => {
    const sandboxes = new MemorySandboxes();
    const computer = sandboxes.provider(computerId("w"));
    const failure: unknown = Object.create(null);
    const unreachable = {
      ...computer,
      exec: async () => {
        throw failure;
      },
      destroy: async () => {
        throw failure;
      },
    };
    const controls = new ComputerControls(() => unreachable);

    expect(await controls.view()).toEqual({
      error: "The computer did not answer: [object Object]",
    });
    expect(await controls.reset("reset in a test")).toEqual({
      ok: false,
      error: "[object Object]",
    });
    expect(controls.running).toBe(undefined);
  });

  it("starts the command MCP servers again on the erased computer, and names the ones that do not answer", async () => {
    const sandboxes = new MemorySandboxes();
    const computer = sandboxes.provider(computerId("w"));
    const server = (name: string, port: number, command?: string): McpServer => ({
      id: `mcp_${name}`,
      name,
      transport: command === undefined ? "http" : "command",
      url: command === undefined ? "https://mcp.example/mcp" : `http://localhost:${port}/mcp`,
      ...(command === undefined ? {} : { command }),
      instructions: "",
      tools: [],
      by: "ana",
      at: NOW,
      listedAt: NOW,
    });
    // A bridge listens on its port when its command can start; one whose command needed an erased file never does.
    sandboxes.serve = (call, read) => {
      const config = JSON.parse(read(call.command.split(" ").at(-1) ?? "") ?? "{}") as {
        port?: number;
        command?: string;
      };
      return config.port === undefined || config.command?.includes("./erased") === true
        ? undefined
        : { port: config.port, fetch: async () => new Response("{}") };
    };
    // The MCP client reaches a server on the computer only where something listens, as the session's does.
    const asked: string[] = [];
    const mcp: McpPort = {
      list: async (url) => {
        asked.push(url);
        const port = Number(new URL(url).port);
        if (!(sandboxes.listening.get(computerId("w"))?.has(port) ?? false))
          throw new Error("nothing listens on this port");
        if (port === 8703) throw new Error("The command is still installing");
        return { tools: [], instructions: "" };
      },
      call: async () => {
        throw new Error("not called");
      },
    };
    await computer.destroy("reset in a test");

    const down = await relaunchCommandServers(
      computer,
      [
        server("everything", 8701, "npx -y @modelcontextprotocol/server-everything"),
        server("local", 8702, "node ./erased/server.js"),
        server("slow", 8703, "npx -y slow-server"),
        server("remote", 0),
      ],
      mcp,
      async () => {},
    );

    expect(down).toEqual(["mcp_local", "mcp_slow"]);
    expect(await computer.servers!.listening()).toContain(8703);
    // A bridge that never listened within its window is not asked: it is named at once.
    expect(asked).toEqual(["http://localhost:8701/mcp", "http://localhost:8703/mcp"]);
    const configs = sandboxes.servers.map(({ command }) => {
      const prefix = `node ${HOME}/${MCP_BRIDGE_PATH} `;
      expect(command.startsWith(prefix)).toBe(true);
      return command.slice(prefix.length);
    });
    expect(new Set(configs).size).toBe(3);
    expect(
      configs.map((config) => JSON.parse(sandboxes.text(computerId("w"), config) ?? "{}")),
    ).toEqual([
      { port: 8701, command: "npx -y @modelcontextprotocol/server-everything" },
      { port: 8702, command: "node ./erased/server.js" },
      { port: 8703, command: "npx -y slow-server" },
    ]);
  });
});

describe("a computer that is almost full", () => {
  it("is told once, with its biggest entries and their sizes, and nothing is deleted", async () => {
    const workspace = await openWorkspace();
    try {
      workspace.state.percent = 93;
      const first = await workspace.look(NOW);
      expect(first.woke).toHaveLength(1);
      const notice = (await workspace.heard()).filter((line) => line.startsWith("[computer]"));
      expect(notice).toHaveLength(1);
      expect(notice[0]).toContain("93%");
      expect(notice[0]).toContain("/home/user/videos (3.0 MB)");
      expect(notice[0]).toContain("/home/user/project (2.0 MB)");
      expect(notice[0]).toContain("/tmp/big.log (1.5 MB)");
      // Telling is all it does: the only commands run on the computer read it.
      expect(workspace.sandboxes.calls.map(({ command }) => command.split(" ")[0])).toEqual([
        "df",
        "du",
      ]);

      // Still full at the next looks, after more use: nothing is said again.
      workspace.state.used = true;
      expect((await workspace.look(NOW + 5 * MINUTE)).woke).toEqual([]);
      workspace.state.used = true;
      workspace.state.percent = 87;
      expect((await workspace.look(NOW + 10 * MINUTE)).woke).toEqual([]);
      // Hovering just under the line is the same crossing.
      workspace.state.used = true;
      workspace.state.percent = DISK_FULL_PERCENT;
      expect((await workspace.look(NOW + 15 * MINUTE)).woke).toEqual([]);
      expect(
        (await workspace.heard()).filter((line) => line.startsWith("[computer]")),
      ).toHaveLength(1);
    } finally {
      await workspace.close();
    }
  });

  it("is told again only after the disk fell clear of the line and filled again", async () => {
    const workspace = await openWorkspace();
    try {
      workspace.state.percent = 91;
      expect((await workspace.look(NOW)).woke).toHaveLength(1);
      workspace.state.used = true;
      workspace.state.percent = 60;
      expect((await workspace.look(NOW + 5 * MINUTE)).woke).toEqual([]);
      workspace.state.used = true;
      workspace.state.percent = 95;
      const again = await workspace.look(NOW + 10 * MINUTE);
      expect(again.woke).toHaveLength(1);
      expect(
        (await workspace.heard()).filter((line) => line.startsWith("[computer]")),
      ).toHaveLength(2);
    } finally {
      await workspace.close();
    }
  });

  it("is read at the look after a bot ran on the computer, and not at a look after none did", async () => {
    const workspace = await openWorkspace([
      fauxAssistantMessage([fauxToolCall("write", { path: "notes.md", content: "Plan.\n" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Saved.")]),
    ]);
    try {
      workspace.state.used = false;
      workspace.state.percent = 99;
      // Nothing ran on the computer: the look does not wake it.
      expect((await workspace.look(NOW)).woke).toEqual([]);
      expect(workspace.sandboxes.calls).toEqual([]);

      // A bot writes a file there: the next look reads the disk, and finds it full.
      await (
        await workspace.main.submit({ type: "input", content: "Write the plan down." }, context)
      ).wait(context);
      expect(workspace.state.used).toBe(true);
      expect((await workspace.look(NOW + 5 * MINUTE)).woke).toHaveLength(1);
      const read = workspace.sandboxes.calls.length;
      expect(read).toBeGreaterThan(0);

      // The turn the notice woke ran on the computer too, so the next look reads the disk once more and says nothing
      // new; its own reading is not a use, so the look after it reads nothing.
      expect((await workspace.look(NOW + 10 * MINUTE)).woke).toEqual([]);
      expect(workspace.sandboxes.calls.slice(read).map(({ command }) => command)).toEqual([
        "df -k /",
      ]);
      expect((await workspace.look(NOW + 15 * MINUTE)).woke).toEqual([]);
      expect(workspace.sandboxes.calls).toHaveLength(read + 1);
    } finally {
      await workspace.close();
    }
  });
});
