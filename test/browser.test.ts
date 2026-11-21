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
import { type Conversation, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { BrowserPort } from "../src/browser.ts";
import { secretBox } from "../src/secrets.ts";
import { saveLogin } from "../src/vault.ts";
import { createAgent } from "../src/chat.ts";
import {
  BROWSER_IDLE_STOP_MS,
  BrowserCore,
  type BrowserExecResult,
  type BrowserHost,
} from "../src/sandbox/browser-core.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/**
 * A container as Cloudflare runs one, in memory: its disk is gone when it stops, and its Chrome holds new cookies in
 * memory until it closes cleanly, which is when it writes them to the profile on that disk.
 */
class FakeContainer {
  running = false;
  starts = 0;
  /** The profile on the container's disk: the cookies Chrome wrote there. */
  disk: string[] | undefined;
  /** Chrome's cookies, written to the disk only when it closes. */
  chrome: string[] | undefined;
  /** Viewers connected to the screen. */
  viewers = 0;
  failSave = false;
  now = 1_000;
  alarm: number | undefined;
  saved: { profile: Uint8Array; at: number } | undefined;
  failRestore = false;
  /** Chrome runs and does not answer. */
  hung = false;
  readonly commands: string[] = [];
  /** The tab agent-browser drives: where it is, the sign-in fields it shows, and what was typed into which. */
  readonly tab = {
    href: "about:blank",
    fields: [] as string[],
    focused: undefined as string | undefined,
    typed: [] as { field: string | undefined; text: string }[],
  };

  readonly host: BrowserHost = {
    now: () => this.now,
    setAlarm: async (at) => {
      this.alarm = at;
    },
    running: () => this.running,
    start: async () => {
      if (this.running) throw new Error("already running");
      this.running = true;
      this.starts++;
      this.disk = undefined;
    },
    stop: async () => {
      this.running = false;
      this.disk = undefined;
      this.chrome = undefined;
    },
    exec: async (command, stdin) => this.#exec(command, stdin),
    screen: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/stats")
        return Response.json({
          clients: Array.from({ length: this.viewers }, (_, id) => ({ id })),
        });
      if (path === "/screenshot")
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "Content-Type": "image/png" },
        });
      return new Response(`viewer ${path}`);
    },
    profile: {
      // In two chunks, as the object stores a large profile.
      read: () =>
        this.saved === undefined
          ? undefined
          : [this.saved.profile.subarray(0, 3), this.saved.profile.subarray(3)],
      write: (profile, at) => {
        this.saved = { profile, at };
      },
      clear: () => {
        this.saved = undefined;
      },
      saved: () =>
        this.saved === undefined
          ? undefined
          : { at: this.saved.at, bytes: this.saved.profile.length },
    },
  };

  /** A person closes Chrome's window from the screen: it exits cleanly, writing its cookies. */
  closeChrome(): void {
    if (this.chrome !== undefined) this.disk = this.chrome;
    this.chrome = undefined;
  }

  #exec(command: readonly string[], stdin?: readonly Uint8Array[]): BrowserExecResult {
    if (!this.running) throw new Error("The container is not running");
    this.commands.push(command.join(" "));
    const ok = (stdout = ""): BrowserExecResult => ({
      exitCode: 0,
      stdout: encoder.encode(stdout),
      stderr: "",
    });
    const [, action, ...args] = command;
    if (action === "restore") {
      if (this.failRestore)
        return { exitCode: 2, stdout: new Uint8Array(), stderr: "tar: truncated" };
      this.disk = JSON.parse(
        (stdin ?? []).map((chunk) => decoder.decode(chunk)).join(""),
      ) as string[];
      return ok();
    }
    if (action === "start") {
      if (this.hung)
        return { exitCode: 1, stdout: new Uint8Array(), stderr: "Chrome runs but does not answer" };
      this.chrome ??= [...(this.disk ?? [])];
      return ok();
    }
    if (action === "save") {
      if (this.failSave) return { exitCode: 1, stdout: new Uint8Array(), stderr: "tar: broken" };
      if (this.chrome !== undefined) this.disk = this.chrome;
      this.chrome = undefined;
      return ok(JSON.stringify(this.disk ?? []));
    }
    if (action === "ab" && this.chrome !== undefined) {
      if (args[0] === "set-cookie") {
        this.chrome.push(args[1]!);
        return ok("✓ Done");
      }
      if (args[0] === "cookies") return ok(this.chrome.join("\n"));
    }
    if (action === "ab" && args[0] === "get" && args[1] === "url") return ok(`${this.tab.href}\n`);
    if (action === "tabs" && this.chrome !== undefined)
      return ok(
        JSON.stringify([
          { id: "W1", type: "service_worker", url: "https://example.com/sw.js" },
          { id: "P1", type: "page", url: this.tab.href },
        ]),
      );
    if (action === "cdp" && args[0] === "P1" && this.chrome !== undefined) {
      const { id, method, params } = JSON.parse(
        (stdin ?? []).map((chunk) => decoder.decode(chunk)).join(""),
      ) as { id: number; method: string; params: { expression?: string; text?: string } };
      const reply = (result: unknown) => ok(JSON.stringify({ id, result }));
      if (method === "Runtime.evaluate") {
        if (params.expression === "location.href")
          return reply({ result: { value: this.tab.href } });
        const field = /pick\["(\w+)"\]/u.exec(params.expression ?? "")?.[1];
        if (field === undefined || !this.tab.fields.includes(field))
          return reply({ result: { value: false } });
        this.tab.focused = field;
        return reply({ result: { value: true } });
      }
      if (method === "Input.insertText") {
        this.tab.typed.push({ field: this.tab.focused, text: String(params.text) });
        return reply({});
      }
      return ok(JSON.stringify({ id, error: { message: `unknown method ${method}` } }));
    }
    return { exitCode: 1, stdout: new Uint8Array(), stderr: `unknown: ${command.join(" ")}` };
  }
}

describe("the workspace's browser", () => {
  it("is still signed in after its container stops and starts again", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);

    expect((await browser.run(["set-cookie", "session=tomsmith"])).exitCode).toBe(0);
    await browser.stop();
    expect(container.running).toBe(false);
    expect(container.disk).toBeUndefined();

    const after = await browser.run(["cookies"]);
    expect(container.starts).toBe(2);
    expect(after.output).toBe("session=tomsmith");
    expect(browser.status()).toMatchObject({ running: true, saved: { at: 1_000 } });
  });

  it("restores the profile before Chrome starts", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["cookies"]);
    await browser.run(["cookies"]);
    await browser.stop();
    container.commands.length = 0;
    await browser.run(["cookies"]);

    expect(container.commands).toEqual(["browser restore", "browser start", "browser ab cookies"]);
  });

  it("forgets every sign-in on reset", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "session=tomsmith"]);
    await browser.stop();
    await browser.run(["cookies"]);

    await browser.reset();
    expect(container.saved).toBeUndefined();
    container.commands.length = 0;
    expect((await browser.run(["cookies"])).output).toBe("");
    expect(container.commands).not.toContain("browser restore");
  });

  it("keeps its sign-ins across a restart", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "session=tomsmith"]);
    await browser.restart();

    expect(container.starts).toBe(1);
    expect(container.saved).toBeDefined();
    expect((await browser.run(["cookies"])).output).toBe("session=tomsmith");
  });

  it("stops when nobody used or watched it for the idle time, saving first", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "session=tomsmith"]);
    expect(container.alarm).toBe(1_000 + BROWSER_IDLE_STOP_MS);

    container.now += BROWSER_IDLE_STOP_MS - 1;
    await browser.alarm();
    expect(container.running).toBe(true);

    // A person watching the screen keeps it up, though the stream sends the object nothing.
    container.now += 2;
    container.viewers = 1;
    await browser.alarm();
    expect(container.running).toBe(true);
    expect(container.alarm).toBe(container.now + BROWSER_IDLE_STOP_MS);

    container.viewers = 0;
    container.now += BROWSER_IDLE_STOP_MS;
    await browser.alarm();
    expect(container.running).toBe(false);
    expect((await browser.run(["cookies"])).output).toBe("session=tomsmith");
  });

  it("does not run on a container that could not take the saved profile", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "session=tomsmith"]);
    await browser.stop();
    container.failRestore = true;

    await expect(browser.run(["cookies"])).rejects.toThrow(
      /Restoring the profile failed.*truncated/,
    );
    // Had it run on, its idle stop would have saved an empty profile over the sign-in.
    expect(container.running).toBe(false);
    container.failRestore = false;
    expect((await browser.run(["cookies"])).output).toBe("session=tomsmith");
  });

  it("opens Chrome again after a person closed it on the screen", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "session=tomsmith"]);
    container.closeChrome();

    expect(await browser.run(["cookies"])).toEqual({ exitCode: 0, output: "session=tomsmith" });
    expect(container.starts).toBe(1);
  });

  it("shows the screen while Chrome hangs, so a person can see it and restart it", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["cookies"]);
    container.hung = true;

    await expect(browser.run(["cookies"])).rejects.toThrow(/does not answer/);
    const screen = await browser.view(new Request("http://localhost/"));
    expect(await screen.text()).toBe("viewer /");
  });

  it("stops even when the save fails, and keeps the profile saved before", async () => {
    const container = new FakeContainer();
    const browser = new BrowserCore(container.host);
    await browser.run(["set-cookie", "a=1"]);
    await browser.stop();
    await browser.run(["set-cookie", "b=2"]);
    container.failSave = true;

    await expect(browser.stop()).rejects.toThrow(/Saving the profile failed.*tar: broken/);
    expect(container.running).toBe(false);
    container.failSave = false;
    expect((await browser.run(["cookies"])).output).toBe("a=1");
  });
});

/** A 1x1 PNG, which the image checks pass. */
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A browser the bots drive, in memory: it answers agent-browser's commands the way it prints them. */
class MemoryBrowser implements BrowserPort {
  readonly calls: string[][] = [];
  url = "about:blank";
  restarts = 0;
  async run(args: readonly string[]) {
    this.calls.push([...args]);
    if (args[0] === "open") {
      this.url = args[1]!;
      return { exitCode: 0, output: `✓ Login Page\n  ${this.url}` };
    }
    if (args[0] === "snapshot")
      return { exitCode: 0, output: '- textbox "Username" [ref=e8]\n- button "Login" [ref=e6]' };
    if (args[0] === "click" && args[1] === "@e404")
      return { exitCode: 1, output: "✗ Element not found: @e404" };
    return { exitCode: 0, output: "✓ Done" };
  }
  async screenshot() {
    return Uint8Array.from(atob(PIXEL), (character) => character.charCodeAt(0));
  }
  async restart() {
    this.restarts++;
  }
  async page() {
    return "P1";
  }
  async cdp(): Promise<unknown> {
    return {};
  }
}

async function openWorkspace(script: FauxResponseStep[]) {
  const faux = fauxProvider();
  faux.setResponses(script);
  const models = createModels();
  models.setProvider(faux.provider);
  const browser = new MemoryBrowser();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: new MemorySandboxes().provider,
    browser: {
      browser,
      takeOverUrl: async () => "https://bots.example/api/computer/",
    },
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  return { harness, browser, agent, root: await harness.root(context) };
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

const toolResults = (messages: readonly Message[]): string[] =>
  messages.filter((message) => message.role === "toolResult").map(textOf);

describe("the bots' browser tools", () => {
  it("drive the workspace's browser and hand its screen to the person", async () => {
    let seen: string[] = [];
    const world = await openWorkspace([
      fauxAssistantMessage(
        [fauxToolCall("browser_open", { url: "https://the-internet.herokuapp.com/login" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("browser_snapshot", { interactive: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("browser_type", { target: "@e8", text: "tomsmith", submit: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("browser_click", { target: "@e404" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("browser_take_over", { reason: "type your password and press Login" })],
        { stopReason: "toolUse" },
      ),
      (request) => {
        seen = toolResults(request.messages);
        return fauxAssistantMessage([fauxText("Sign in here, then tell me.")]);
      },
    ]);
    await say(world.root, "Sign me in to the demo site.");

    const offered = (await world.root.agent(context)).tools.map(({ name }) => name);
    expect(offered).toEqual(
      expect.arrayContaining([
        "browser_open",
        "browser_snapshot",
        "browser_click",
        "browser_type",
        "browser_press",
        "browser_screenshot",
        "browser_tab",
        "browser_take_over",
        "browser_restart",
      ]),
    );
    expect(world.browser.calls).toEqual([
      ["open", "https://the-internet.herokuapp.com/login"],
      ["snapshot", "-c", "-i"],
      ["fill", "@e8", "--", "tomsmith"],
      ["press", "Enter"],
      ["click", "@e404"],
    ]);
    expect(seen[1]).toContain("[ref=e8]");
    // A command that failed reaches the model as a failure, with agent-browser's own reason.
    expect(seen[3]).toContain("Element not found: @e404");
    expect(seen[4]).toContain("https://bots.example/api/computer/");
    await world.harness.close(context);
  });

  it("show the model the screen as an image", async () => {
    let image: unknown;
    const world = await openWorkspace([
      fauxAssistantMessage([fauxToolCall("browser_screenshot", {})], { stopReason: "toolUse" }),
      (request) => {
        const result = request.messages.findLast((message) => message.role === "toolResult");
        image = Array.isArray(result?.content)
          ? result.content.find((part) => part.type === "image")
          : undefined;
        return fauxAssistantMessage([fauxText("I see the page.")]);
      },
    ]);
    await say(world.root, "What is on the screen?");

    expect(image).toEqual({ type: "image", data: PIXEL, mimeType: "image/png" });
    await world.harness.close(context);
  });

  it("are the computer's: a session without one gets none", () => {
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      sessionKey: "test",
      sandboxes: undefined,
      browser: { browser: new MemoryBrowser(), takeOverUrl: async () => "" },
    });
    expect(agent.chatTools.filter((name) => name.startsWith("browser_"))).toEqual([]);
  });
});

describe("the vault's logins in the workspace's browser", () => {
  it("fills a saved login into the tab the bots drive, typed over DevTools inside the container", async () => {
    const password = "correct horse battery staple";
    const container = new FakeContainer();
    const core = new BrowserCore(container.host);
    // The browser computer as the agent Worker reaches it: its Durable Object's methods, here on the core directly.
    const browser: BrowserPort = {
      run: (args) => core.run(args),
      screenshot: () => core.screenshot(),
      restart: () => core.restart(),
      page: () => core.page(),
      cdp: (page, method, params) => core.cdp(page, method, params),
    };
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("use_login", { site: "github.com" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Signed in.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const box = secretBox("test-secrets-key", "test");
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      sessionKey: "test",
      sandboxes: new MemorySandboxes().provider,
      secrets: box,
      browser: { browser, takeOverUrl: async () => "https://bots.example/api/computer/" },
    });
    const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
    await saveLogin(
      harness,
      box,
      { site: "github.com", username: "ada", password, by: "ada" },
      context,
    );
    // The bots opened GitHub's sign-in page in the workspace's browser.
    await core.run(["cookies"]);
    container.tab.href = "https://github.com/login";
    container.tab.fields = ["username", "password"];

    const root = await harness.root(context);
    await say(root, "Sign in to GitHub.");

    expect(container.tab.typed).toEqual([
      { field: "username", text: "ada" },
      { field: "password", text: password },
    ]);
    // Each value went to the container on stdin: no command it ran carries the password.
    expect(container.commands).toContain("browser cdp P1");
    expect(container.commands.some((command) => command.includes(password))).toBe(false);
    await harness.close(context);
  });
});
