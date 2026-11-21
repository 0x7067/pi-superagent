import { obj, opt, str, bool } from "@earendil-works/pi-schema";
import { defineExtension, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { computerId } from "./computer.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import type { LoginBrowser } from "./vault.ts";

/**
 * The browser half of the workspace's computer (ADR 0001), as the agent sees it: the sandbox Worker's
 * `BrowserComputer`, one per workspace, shared by every bot. Tests answer it from memory.
 */
export interface BrowserPort {
  /** Runs agent-browser on the workspace's Chrome: `["open", url]`, `["snapshot", "-i"]`, `["click", "@e3"]`. */
  run(args: readonly string[]): Promise<{ readonly exitCode: number; readonly output: string }>;
  /** The screen as a person sees it, as a PNG. */
  screenshot(): Promise<Uint8Array>;
  /** Closes Chrome, keeping its sign-ins, and opens it again. */
  restart(): Promise<void>;
  /** The DevTools id of the tab agent-browser drives: the page a person watching sees. */
  page(): Promise<string>;
  /** One DevTools command on the tab `page`: its result. */
  cdp(page: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/**
 * The workspace's browser as the vault fills a login into it: the tab the bots drive, for one use, over DevTools
 * commands the browser computer sends inside its container.
 */
export const loginBrowser = (browser: BrowserPort): LoginBrowser => ({
  withPage: async (use) => {
    const page = await browser.page();
    return use({ send: (method, params) => browser.cdp(page, method, params) });
  },
});

/** The workspace's browser in the sandbox Worker. */
export function browserPort(
  namespace: DurableObjectNamespace<BrowserComputer>,
  sessionKey: string,
): BrowserPort {
  const stub = () => namespace.getByName(computerId(sessionKey));
  return {
    run: async (args) => stub().run([...args]),
    screenshot: async () => stub().screenshot(),
    restart: async () => stub().restart(),
    page: async () => stub().page(),
    cdp: async (page, method, params) => stub().cdp(page, method, params),
  };
}

/** agent-browser's answers run long on big pages; the model gets the head of one. */
const MAX_OUTPUT_CHARACTERS = 30_000;

function text(output: string) {
  const bounded =
    output.length > MAX_OUTPUT_CHARACTERS
      ? `${output.slice(0, MAX_OUTPUT_CHARACTERS)}\n[cut at ${MAX_OUTPUT_CHARACTERS} characters]`
      : output;
  return { output: [{ type: "text" as const, text: bounded || "Done." }], details: null };
}

async function run(browser: BrowserPort, args: readonly string[]): Promise<string> {
  const result = await browser.run(args);
  if (result.exitCode !== 0) throw new Error(result.output || `agent-browser ${args[0]} failed`);
  return result.output;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export const BROWSER_GUIDE =
  "You have a web browser, Chrome, on this workspace's computer, shared by every bot of the workspace. It keeps its " +
  "sign-ins, cookies and open tabs between conversations, restarts and days, so a site a person signed in to once " +
  "stays signed in for every bot. Work in it with browser_open, then browser_snapshot to read the page: the snapshot " +
  "lists the page's elements with refs such as @e3, which browser_click and browser_type take. browser_screenshot " +
  "shows the screen as a person sees it. When a page needs the person — to sign in, approve a passkey or a second " +
  "factor, solve a CAPTCHA, or confirm a payment — call browser_take_over and give them the link it returns, say " +
  "what to do there, and wait for them to tell you they are done; never ask for a password in the chat. When they " +
  "are done, browser_tab shows the tabs, in case they left the page in another one. If the " +
  "browser hangs, browser_restart closes and reopens it with its sign-ins.";

export type BrowserToolsOptions = {
  readonly browser: BrowserPort;
  /** The address of the page where a person watches the screen and takes it over. */
  readonly takeOverUrl: () => Promise<string>;
};

export function createBrowserTools({ browser, takeOverUrl }: BrowserToolsOptions) {
  const open = {
    name: "browser_open",
    description:
      "Open a URL in the workspace's browser, in the tab a person watching sees. Returns the page's title and URL.",
    parameters: obj({ url: str({ description: "The address to open, with its scheme" }) }),
    execute: async ({ url }: { url: string }) => text(await run(browser, ["open", url])),
  } satisfies ToolRegistration;
  const snapshot = {
    name: "browser_snapshot",
    description:
      "Read the open page: its text and elements as an accessibility tree, each element with a ref such as @e3 " +
      "for browser_click and browser_type.",
    parameters: obj({
      interactive: opt(
        bool({ description: "Only the elements a person can use: links, buttons, fields" }),
      ),
    }),
    replay: "safe",
    execute: async ({ interactive }: { interactive?: boolean }) =>
      text(await run(browser, ["snapshot", "-c", ...(interactive === true ? ["-i"] : [])])),
  } satisfies ToolRegistration;
  const click = {
    name: "browser_click",
    description:
      "Click an element of the open page: a ref from browser_snapshot (@e3) or a CSS selector.",
    parameters: obj({ target: str({ description: "A ref such as @e3, or a CSS selector" }) }),
    execute: async ({ target }: { target: string }) => text(await run(browser, ["click", target])),
  } satisfies ToolRegistration;
  const type = {
    name: "browser_type",
    description:
      "Replace the text of a field of the open page, and press Enter after it when `submit` is true.",
    parameters: obj({
      target: str({ description: "A ref such as @e3, or a CSS selector" }),
      text: str({ description: "The text the field gets" }),
      submit: opt(bool({ description: "Press Enter after typing" })),
    }),
    execute: async ({
      target,
      text: value,
      submit,
    }: {
      target: string;
      text: string;
      submit?: boolean;
    }) => {
      // After `--` the text is the text, even when it starts like one of agent-browser's own flags (`--help`).
      const typed = await run(browser, ["fill", target, "--", value]);
      return text(submit === true ? `${typed}\n${await run(browser, ["press", "Enter"])}` : typed);
    },
  } satisfies ToolRegistration;
  const press = {
    name: "browser_press",
    description: "Press a key on the open page: Enter, Tab, Escape, ArrowDown, Control+a.",
    parameters: obj({ key: str({ description: "The key, as Playwright names it" }) }),
    execute: async ({ key }: { key: string }) => text(await run(browser, ["press", key])),
  } satisfies ToolRegistration;
  const screenshot = {
    name: "browser_screenshot",
    description:
      "See the browser's screen as a person sees it, browser frame and dialogs included, as an image.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => ({
      output: [
        { type: "image" as const, data: base64(await browser.screenshot()), mimeType: "image/png" },
      ],
      details: null,
    }),
  } satisfies ToolRegistration;
  const tab = {
    name: "browser_tab",
    description:
      "List the browser's tabs, or switch to one by its id (t1, t2) from that list. After a person used the screen, " +
      "the page they left may be in another tab than yours.",
    parameters: obj({
      tab: opt(str({ description: "The id of the tab to switch to, such as t2" })),
    }),
    execute: async ({ tab: id }: { tab?: string }) =>
      text(await run(browser, id === undefined ? ["tab"] : ["tab", id])),
  } satisfies ToolRegistration;
  const takeOver = {
    name: "browser_take_over",
    description:
      "Hand the browser's screen to the person: returns the link where they watch it and use it themselves, to sign " +
      "in, approve a passkey or a second factor, or solve a CAPTCHA. Give them the link and what to do, then wait.",
    parameters: obj({
      reason: str({ description: "What the person should do there, in a few words" }),
    }),
    replay: "safe",
    execute: async ({ reason }: { reason: string }) =>
      text(
        `Give the person this link to the browser's screen: ${await takeOverUrl()}\n` +
          `Tell them to ${reason}, and to tell you when they are done. Everything they do there stays in the ` +
          "browser for every bot of the workspace.",
      ),
  } satisfies ToolRegistration;
  const restart = {
    name: "browser_restart",
    description:
      "Close and reopen the workspace's browser, keeping its sign-ins: for a page or a browser that does not answer.",
    parameters: obj({}),
    execute: async () => {
      await browser.restart();
      return text("The browser restarted.");
    },
  } satisfies ToolRegistration;
  return [open, snapshot, click, type, press, screenshot, tab, takeOver, restart];
}

/** The browser's tools and its prompt section, for every conversation that runs on the workspace's computer. */
export function createBrowserExtension(options: BrowserToolsOptions) {
  const tools = createBrowserTools(options);
  const extension = defineExtension({
    name: "browser",
    tools,
    sections: [section("browser", () => BROWSER_GUIDE, { tag: false })],
  });
  return { extension, tools };
}

/** Where a workspace's take-over page lives, under the path that admits its people. */
export const BROWSER_PATH = "computer/";

/**
 * Serves a workspace's take-over page to a person the caller already signed in: `rest` is the path after the
 * workspace's prefix and `computer/`. `""` is the page, `screen/...` is Voxl's viewer, which this Worker proxies so its
 * port and its sign-in stay inside the sandbox Worker, and `restart` and `reset` (POST) recover the browser.
 */
export async function browserRoute(
  request: Request,
  namespace: DurableObjectNamespace<BrowserComputer>,
  sessionKey: string,
  rest: string,
): Promise<Response> {
  const stub = namespace.getByName(computerId(sessionKey));
  if (rest === "" && request.method === "GET") return takeOverPage();
  if (rest === "status" && request.method === "GET")
    return Response.json(await stub.status(), { headers: { "Cache-Control": "no-store" } });
  if ((rest === "restart" || rest === "reset" || rest === "stop") && request.method === "POST") {
    await (rest === "restart" ? stub.restart() : rest === "reset" ? stub.reset() : stub.stop());
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (rest.startsWith("screen/")) {
    const url = new URL(request.url);
    url.pathname = `/${rest.slice("screen/".length)}`;
    const response = await stub.fetch(new Request(url, request));
    if (response.webSocket !== null && response.webSocket !== undefined) return response;
    // Only this origin's own page may frame the screen.
    const framed = new Response(response.body, response);
    framed.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
    return framed;
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}

/** The take-over page: the live screen, with the ways to recover the browser. */
function takeOverPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workspace browser</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f7f9; --fg: #16181d; --muted: #5d6470; --line: #d9dce1; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111317; --fg: #eceef1; --muted: #9aa1ac; --line: #2a2e35; } }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.4 system-ui, sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px 16px; border-bottom: 1px solid var(--line); }
  header p { margin: 0 auto 0 0; color: var(--muted); }
  button { font: inherit; padding: 6px 12px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  iframe { flex: 1; width: 100%; border: 0; background: #000; }
</style>
</head>
<body>
<header>
  <p id="note">Your bots' browser. Sign in or answer the page, then tell the bot you are done.</p>
  <button id="restart" type="button">Restart browser</button>
  <button id="reset" type="button">Sign out of everything</button>
</header>
<iframe id="screen" src="screen/" title="The browser's screen" allow="clipboard-read; clipboard-write"></iframe>
<script>
  const note = document.getElementById("note");
  async function act(name, doing, done) {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    note.textContent = doing;
    try {
      const response = await fetch(name, { method: "POST" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      note.textContent = done;
      document.getElementById("screen").src = "screen/";
    } catch (error) {
      note.textContent = "That did not work: " + error.message;
    } finally {
      for (const button of document.querySelectorAll("button")) button.disabled = false;
    }
  }
  document.getElementById("restart").onclick = () =>
    act("restart", "Restarting the browser…", "The browser restarted, with its sign-ins.");
  document.getElementById("reset").onclick = () => {
    if (confirm("Sign the browser out of every site, for every bot of this workspace?"))
      act("reset", "Signing out of everything…", "The browser starts over, signed in nowhere.");
  };
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'self'",
    },
  });
}
