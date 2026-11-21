import { bool, lit, obj, opt, str } from "@earendil-works/pi-schema";
import {
  defineExtension,
  ROOT_CONVERSATION_ID,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { computerId } from "./computer.ts";
import type { BrowserComputer } from "./sandbox/browser.ts";
import type { LoginBrowser } from "./vault.ts";
import { IDENTITY_HEADER } from "./auth.ts";
import {
  type DemonstrationInput,
  type DemonstrationResult,
  MAX_DEMONSTRATION_DESCRIPTION,
} from "./teach.ts";

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/**
 * The browser half of the workspace's computer (ADR 0001), as the agent sees it: the sandbox Worker's
 * `BrowserComputer`, one per workspace, shared by every bot. Each bot, a conversation `bot`, has a screen of its own
 * on it: a window of the one Chrome, whose sign-ins every bot shares. Tests answer it from memory.
 */
export interface BrowserPort {
  /** Runs agent-browser on the bot's screen: `["open", url]`, `["snapshot", "-i"]`, `["click", "@e3"]`. */
  run(
    bot: number,
    args: readonly string[],
  ): Promise<{ readonly exitCode: number; readonly output: string }>;
  /** The bot's screen as a person sees it, as a PNG. */
  screenshot(bot: number): Promise<Uint8Array>;
  /** Closes Chrome, keeping its sign-ins, and opens it again. */
  restart(): Promise<void>;
  /** The DevTools id of the bot's tab: the page it and a person watching its screen see. */
  page(bot: number): Promise<string>;
  /** One DevTools command on the tab `page`: its result. */
  cdp(page: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Closes the bot's screen, as its conversation closes or is deleted. */
  close(bot: number): Promise<void>;
}

/**
 * The workspace's browser as the vault fills a login into it for the bot `bot`: the tab of its screen, for one use,
 * over DevTools commands the browser computer sends inside its container.
 */
export const loginBrowser = (browser: BrowserPort, bot: number): LoginBrowser => ({
  withPage: async (use) => {
    const page = await browser.page(bot);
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
    run: async (bot, args) => stub().run(bot, [...args]),
    screenshot: async (bot) => stub().screenshot(bot),
    restart: async () => stub().restart(),
    page: async (bot) => stub().page(bot),
    cdp: async (page, method, params) => stub().cdp(page, method, params),
    close: async (bot) => stub().close(bot),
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

async function run(browser: BrowserPort, bot: number, args: readonly string[]): Promise<string> {
  const result = await browser.run(bot, args);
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
  "You have a web browser, Chrome, on this workspace's computer, shared by every bot of the workspace. You browse on " +
  "a screen of your own, a window other bots do not use, so they work in theirs at the same time; its sign-ins and " +
  "cookies are every bot's, and stay between conversations, restarts and days, so a site a person signed in to once " +
  "stays signed in for every bot. Work in it with browser_open, then browser_snapshot to read the page: the snapshot " +
  "lists the page's elements with refs such as @e3, which browser_click and browser_type take. browser_screenshot " +
  "shows your screen as a person sees it. When a page needs the person — to sign in, approve a passkey or a second " +
  "factor, solve a CAPTCHA, or confirm a payment — call browser_take_over and give them the link it returns, say " +
  "what to do there, and wait for them to tell you they are done; never ask for a password in the chat. When they " +
  "are done, browser_tab shows the tabs, in case they left the page in another one. If the " +
  "browser hangs, browser_restart closes and reopens it with its sign-ins, for every bot. A person can also teach you a task by " +
  "doing it once: on the page browser_take_over links to, Teach a task records what they do in the browser for up " +
  "to ten minutes and hands you the steps and pictures, from which you draft a skill for them to approve.";

export type BrowserToolsOptions = {
  readonly browser: BrowserPort;
  /** The address of the page where a person watches the bot's screen and takes it over. */
  readonly takeOverUrl: (bot: number) => Promise<string>;
};

/** The bot a tool call is from: its conversation. */
const botOf = (api: { readonly conversationId: number }): number => Number(api.conversationId);

export function createBrowserTools({ browser, takeOverUrl }: BrowserToolsOptions) {
  const open = {
    name: "browser_open",
    description:
      "Open a URL in the workspace's browser, in the tab a person watching sees. Returns the page's title and URL.",
    parameters: obj({ url: str({ description: "The address to open, with its scheme" }) }),
    execute: async ({ url }: { url: string }, api) =>
      text(await run(browser, botOf(api), ["open", url])),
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
    execute: async ({ interactive }: { interactive?: boolean }, api) =>
      text(
        await run(browser, botOf(api), ["snapshot", "-c", ...(interactive === true ? ["-i"] : [])]),
      ),
  } satisfies ToolRegistration;
  const click = {
    name: "browser_click",
    description:
      "Click an element of the open page: a ref from browser_snapshot (@e3) or a CSS selector.",
    parameters: obj({ target: str({ description: "A ref such as @e3, or a CSS selector" }) }),
    execute: async ({ target }: { target: string }, api) =>
      text(await run(browser, botOf(api), ["click", target])),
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
    execute: async (
      {
        target,
        text: value,
        submit,
      }: {
        target: string;
        text: string;
        submit?: boolean;
      },
      api,
    ) => {
      const bot = botOf(api);
      // After `--` the text is the text, even when it starts like one of agent-browser's own flags (`--help`).
      const typed = await run(browser, bot, ["fill", target, "--", value]);
      return text(
        submit === true ? `${typed}\n${await run(browser, bot, ["press", "Enter"])}` : typed,
      );
    },
  } satisfies ToolRegistration;
  const press = {
    name: "browser_press",
    description: "Press a key on the open page: Enter, Tab, Escape, ArrowDown, Control+a.",
    parameters: obj({ key: str({ description: "The key, as Playwright names it" }) }),
    execute: async ({ key }: { key: string }, api) =>
      text(await run(browser, botOf(api), ["press", key])),
  } satisfies ToolRegistration;
  const screenshot = {
    name: "browser_screenshot",
    description: "See your screen as a person sees it: the page you have open, as an image.",
    parameters: obj({}),
    // A script gets the image block, which code mode's `image()` shows: without a schema code mode hands a script a
    // tool's text output, images left out, and a screenshot has no text, so the script got "".
    structuredOutputSchema: obj(
      { type: lit("image"), data: str(), mimeType: str() },
      { open: true },
    ),
    replay: "safe",
    execute: async (_args: object, api) => {
      const block = {
        type: "image" as const,
        data: base64(await browser.screenshot(botOf(api))),
        mimeType: "image/png",
      };
      return { output: [block], structuredOutput: block, details: null };
    },
  } satisfies ToolRegistration;
  const tab = {
    name: "browser_tab",
    description:
      "List the browser's tabs, or make one your screen by its id (t1, t2) from that list. After a person used the " +
      "screen, the page they left may be in another tab than yours. Another bot's screen cannot be taken.",
    parameters: obj({
      tab: opt(str({ description: "The id of the tab to switch to, such as t2" })),
    }),
    execute: async ({ tab: id }: { tab?: string }, api) =>
      text(await run(browser, botOf(api), id === undefined ? ["tab"] : ["tab", id])),
  } satisfies ToolRegistration;
  const takeOver = {
    name: "browser_take_over",
    // Only the model calls it, never a script: the app shows the take-over link from this call.
    callers: ["model"],
    description:
      "Hand your screen to the person: returns the link where they watch it and use it themselves, to sign " +
      "in, approve a passkey or a second factor, or solve a CAPTCHA. Give them the link and what to do, then wait.",
    parameters: obj({
      reason: str({ description: "What the person should do there, in a few words" }),
    }),
    replay: "safe",
    execute: async ({ reason }: { reason: string }, api) =>
      text(
        `Give the person this link to your screen in the browser: ${await takeOverUrl(botOf(api))}\n` +
          `Tell them to ${reason}, and to tell you when they are done. Everything they do there stays in the ` +
          "browser for every bot of the workspace.",
      ),
  } satisfies ToolRegistration;
  const restart = {
    name: "browser_restart",
    description:
      "Close and reopen the workspace's browser, keeping its sign-ins: for a page or a browser that does not answer. " +
      "It closes every bot's screen; each opens again on its page.",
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

/** Who a demonstration goes to: the workspace's Session, and the signed-in person who recorded it. */
export type BrowserTeacher = {
  readonly session: {
    demonstrated(
      conversationId: number | undefined,
      input: DemonstrationInput,
    ): Promise<DemonstrationResult>;
  };
  readonly author: string;
};

/** The bot a request names in its body's `chat`, the main one by default. */
async function chatOf(request: Request): Promise<{ readonly body: unknown; readonly bot: number }> {
  const body: unknown = await request.json().catch(() => ({}));
  const chat = Number(field(body, "chat"));
  return { body, bot: Number.isSafeInteger(chat) && chat >= 1 ? chat : ROOT_CONVERSATION_ID };
}

/**
 * Serves a workspace's take-over page to a person the caller already signed in: `rest` is the path after the
 * workspace's prefix and `computer/`. `""` is the page, which opens on the screen of the bot its `?chat=` names,
 * `screen/...` is Voxl's viewer, which this Worker proxies so its port and its sign-in stay inside the sandbox Worker,
 * and `restart` and `reset` (POST) recover the browser. `screens` lists the bots' screens and `show` (POST
 * `{"chat"}`) puts one in front. `record` (POST `{"chat"?}`) starts recording a demonstration on that bot's screen, the
 * main one's by default, and `record/stop` (POST `{"description"}`) stops it and gives it to the bot it was recorded
 * for (src/teach.ts); its `chat` names the bot only for a recording kept from before screens per bot.
 * `record/cancel` (POST) stops it and forgets it, handing the bot nothing.
 * `still?chat=` is a picture of that bot's screen, 204 while it has none.
 */
export async function browserRoute(
  request: Request,
  namespace: DurableObjectNamespace<BrowserComputer>,
  sessionKey: string,
  rest: string,
  teacher: BrowserTeacher,
): Promise<Response> {
  const stub = namespace.getByName(computerId(sessionKey));
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  if (rest === "" && request.method === "GET") return takeOverPage();
  if (rest === "record" && request.method === "POST")
    return json(await stub.record((await chatOf(request)).bot));
  if (rest === "screens" && request.method === "GET") return json(await stub.screens());
  // The preview a chat's details panel shows: a still of the bot's screen, or 204 while it has none to show. Looking
  // never starts the browser or opens a screen.
  if (rest === "still" && request.method === "GET") {
    const chat = Number(new URL(request.url).searchParams.get("chat"));
    const still = await stub.still(
      Number.isSafeInteger(chat) && chat >= 1 ? chat : ROOT_CONVERSATION_ID,
    );
    return still === undefined
      ? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
      : new Response(still, {
          headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
        });
  }

  if (rest === "show" && request.method === "POST") {
    await stub.show((await chatOf(request)).bot);
    return json({ ok: true });
  }
  if (rest === "record/stop" && request.method === "POST") {
    const { body, bot } = await chatOf(request);
    const description =
      typeof field(body, "description") === "string" ? String(field(body, "description")) : "";
    if (description.length > MAX_DEMONSTRATION_DESCRIPTION)
      return json(
        {
          ok: false,
          error: `Say what the task is for in ${MAX_DEMONSTRATION_DESCRIPTION} characters at most`,
        },
        400,
      );
    const stopped = await stub.stopRecording();
    if (stopped === undefined) return json({ ok: false, error: "Nothing is being recorded" }, 404);
    // To the bot whose screen it was recorded on, whichever screen the page shows now.
    const { bot: recordedFor, ...demonstration } = stopped;
    const identity = request.headers.get(IDENTITY_HEADER);
    const result = await teacher.session.demonstrated(recordedFor ?? bot, {
      author: teacher.author,
      ...(identity === null || identity === "" ? {} : { identity }),
      description,
      demonstration,
    });
    // Forgotten only once the bot has it: a hand-off that failed or threw leaves it for the person's next stop, which
    // hands over the same demonstration under the same request id.
    if (result.ok) await stub.forgetRecording(demonstration.startedAt);
    return json(result, result.ok ? 200 : 422);
  }
  if (rest === "record/cancel" && request.method === "POST") {
    // The person changed their mind: what was recorded goes, and no bot is told. With nothing recording it is the same
    // answer, so a Cancel pressed twice, or after the ten minutes ran out, never fails.
    const stopped = await stub.stopRecording();
    if (stopped !== undefined) await stub.forgetRecording(stopped.startedAt);
    return json({ ok: true });
  }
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

/** The take-over page: the live screen, on the screen of the bot that asked, with the ways to recover the browser. */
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
  input, select { font: inherit; padding: 6px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  input { min-width: 16rem; }
  select { max-width: 100%; }
  iframe { flex: 1; width: 100%; border: 0; background: #000; }
</style>
</head>
<body>
<header>
  <p id="note">Your bots' browser. Sign in or answer the page, then tell the bot you are done.</p>
  <select id="screens" aria-label="Whose screen to show" hidden></select>
  <input id="task" type="text" maxlength="1000" placeholder="The task you will show, such as: file this week's expenses" aria-label="The task you will show" hidden>
  <button id="teach" type="button">Teach a task</button>
  <button id="restart" type="button">Restart browser</button>
  <button id="reset" type="button">Sign out of everything</button>
</header>
<iframe id="screen" src="screen/" title="The browser's screen" allow="clipboard-read; clipboard-write"></iframe>
<script>
  const note = document.getElementById("note");
  // Each bot browses in a window of its own: the page opens on the screen of the bot whose chat it names, and the list
  // brings another bot's to the front. Teach a task goes to the bot whose screen is shown.
  const params = new URLSearchParams(location.search);
  const screens = document.getElementById("screens");
  async function show(chat) {
    await fetch("show", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat }) });
    params.set("chat", String(chat));
    history.replaceState(null, "", "?" + params);
  }
  async function listScreens() {
    try {
      const listed = await (await fetch("screens")).json();
      const chat = Number(params.get("chat") || 1);
      screens.replaceChildren(...listed.map((screen) => {
        const option = document.createElement("option");
        option.value = String(screen.bot);
        const page = screen.title || screen.url;
        option.textContent = (screen.bot === 1 ? "Main chat" : "Chat " + screen.bot) + (page ? ": " + page : "");
        option.selected = screen.bot === chat;
        return option;
      }));
      screens.hidden = listed.length < 2;
    } catch {}
  }
  screens.onchange = () => show(Number(screens.value)).then(listScreens);
  // A demonstration under way keeps its own screen in front, whichever chat the link names.
  fetch("status").then((response) => response.json()).then((status) => {
    const under = status.recording && Date.now() < status.recording.startedAt + LIMIT ? status.recording : undefined;
    show(Number((under && under.bot) || params.get("chat") || 1)).then(listScreens, listScreens);
    if (under) recording(under.startedAt);
  }, () => show(Number(params.get("chat") || 1)).then(listScreens, listScreens));
  async function act(name, doing, done) {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    note.textContent = doing;
    try {
      const response = await fetch(name, { method: "POST" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      note.textContent = done;
      document.getElementById("screen").src = "screen/";
      await show(Number(params.get("chat") || 1)).then(listScreens);
    } catch (error) {
      note.textContent = "That did not work: " + error.message;
    } finally {
      for (const button of document.querySelectorAll("button")) button.disabled = false;
    }
  }
  // Teach a task: the person says what they will show, records it for ten minutes at most, and the bot drafts a skill.
  const teach = document.getElementById("teach");
  const task = document.getElementById("task");
  const LIMIT = 10 * 60 * 1000;
  let started = 0;
  let ticking = 0;
  const clock = (ms) => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  function recording(at) {
    started = at;
    // The demonstration goes to the bot whose screen it is recorded on: the screen stays until it stops.
    screens.disabled = true;
    task.hidden = false;
    teach.textContent = "Stop and teach";
    clearInterval(ticking);
    ticking = setInterval(() => {
      const left = started + LIMIT - Date.now();
      if (left <= 0) return stop();
      note.textContent = "Recording what you do in the browser, " + clock(Date.now() - started) +
        " of 10:00. Keep passwords for the bot's secure forms.";
    }, 1000);
  }
  async function stop() {
    clearInterval(ticking);
    teach.disabled = true;
    note.textContent = "Handing the recording to your bot…";
    try {
      const chat = params.get("chat");
      const response = await fetch("record/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: task.value, ...(chat ? { chat: Number(chat) } : {}) }),
      });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error || "HTTP " + response.status);
      note.textContent = "Your bot has the " + answer.steps + " steps you showed: it drafts a skill and asks you to approve it in the chat.";
      task.value = "";
      task.hidden = true;
    } catch (error) {
      note.textContent = "That did not work: " + error.message;
    } finally {
      started = 0;
      screens.disabled = false;
      teach.textContent = "Teach a task";
      teach.disabled = false;
    }
  }
  teach.onclick = async () => {
    if (started !== 0) return stop();
    if (task.hidden) {
      task.hidden = false;
      task.focus();
      note.textContent = "Say what you will show, then press Teach a task again and do it once in the browser.";
      return;
    }
    teach.disabled = true;
    try {
      const chat = params.get("chat");
      const response = await fetch("record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(chat ? { chat: Number(chat) } : {}),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      recording((await response.json()).startedAt);
    } catch (error) {
      note.textContent = "That did not work: " + error.message;
    } finally {
      teach.disabled = false;
    }
  };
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
