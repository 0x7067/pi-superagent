/**
 * The workspace's browser, apart from Cloudflare (ADR 0001): a Chrome in a container that stops when nobody uses it,
 * whose profile (sign-ins, cookies, local storage) outlives the container because this object keeps it.
 *
 * A container's disk is ephemeral: "When a Container instance goes to sleep, the next time it starts, it uses a fresh
 * disk from the container image" (https://developers.cloudflare.com/containers/concepts/architecture/#use-snapshots).
 * So every stop is a save: Chrome is closed over CDP first, which writes the cookies it holds in memory (a signal
 * loses the last ~30 s of them, docs/research/voxl-spike.md), then its profile, without caches, is read out and kept in
 * this object's storage. Every start puts it back before Chrome starts. A stop this object does not make (Cloudflare's
 * SIGTERM on a rollout, a crash's restart, the inactivity backstop) is saved by the container itself: browser/start.sh
 * traps the signal, closes Chrome the same way and hands the profile over ({@link BrowserCore.handOver}). It also hands
 * it over every five minutes while it runs, when the profile changed, without closing Chrome, so a container that dies
 * without a signal loses minutes of sign-ins, not the whole session. Snapshots (`snapshotContainer`) would keep the
 * whole disk, but they are tied to the image they came from, expire after 30 days and cannot be deleted
 * (https://developers.cloudflare.com/containers/guides/snapshots/), so a reset or an image update would lose or keep
 * the wrong thing.
 *
 * Each bot has a screen of its own on this one Chrome, as Grok Bot's Bots each have "its own screen on the shared
 * computer" (https://docs.x.ai/grok-bot/computer-and-apps.md): a window whose tab its agent-browser session is pinned
 * to (`browser screen`, `browser ab`), so bots browse in parallel without taking each other's page, while cookies and
 * sign-ins, which belong to the profile, stay shared. A bot's calls run one at a time on its screen. Which tab is whose
 * is kept in this object's storage, and the container keeps which tab each session is pinned to: when Chrome no longer
 * has it (a new container, a Chrome that restarted, a window a person closed), the bot's next use opens it a new
 * window, on the page it showed when Chrome was last closed by a save. A save closes the bots' windows first, so
 * Chrome, which opens again the windows it had (RestoreOnStartup), does not bring them back beside the new ones.
 */

import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { MAX_DEMONSTRATION_MS } from "../teaching-policy.ts";
import {
  type Demonstration,
  type DemonstrationSink,
  DemonstrationRecorder,
  type DevtoolsSocket,
} from "./browser-record.ts";

/** A browser nobody has used, or watched, for this long is stopped. */
export const BROWSER_IDLE_STOP_MS = 10 * 60_000;
/** While a demonstration records, the browser looks this often that its recorder is still connected. */
export const RECORDING_CHECK_MS = 30_000;
/** How long a stop waits for the last picture of a demonstration. */
const LAST_FRAME_MS = 5_000;

/** Where a demonstration is kept while it records: this object's storage, so a restart of the object keeps it. */
export interface DemonstrationStore extends DemonstrationSink {
  /** When the demonstration kept now started; `undefined` when none is kept. */
  started(): number | undefined;
  /** Forgets any demonstration kept, and starts keeping one, made on the screen of the bot `bot`. */
  begin(at: number, bot: number): void;
  /** The bot whose screen the demonstration kept now is made on. */
  bot(): number | undefined;
  /** Marks the demonstration kept as stopped, the first time only: nothing more is recorded into it. */
  end(at: number): void;
  /** When the demonstration kept was stopped; `undefined` while it records, or when none is kept. */
  ended(): number | undefined;
  read(): Omit<Demonstration, "endedAt"> | undefined;
  clear(): void;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface BrowserExecResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

/** Where the saved profile is kept: this object's storage. */
export interface ProfileStore {
  /** The saved profile, in the chunks it is stored in; `undefined` when none is kept. */
  read(): readonly Uint8Array[] | undefined;
  write(profile: Uint8Array, at: number): void;
  clear(): void;
  /** When it was last written, and its size; `undefined` when none is kept. */
  saved(): { readonly at: number; readonly bytes: number } | undefined;
  /**
   * The key of the container whose hand-overs are taken: given to it when it starts, and kept once it holds the saved
   * profile. `undefined` while no container's are taken. Stored, so an object that restarts on a running container
   * still takes its saves.
   */
  key(): string | undefined;
  setKey(key: string | undefined): void;
}

/** A bot's screen. */
export type Screen = {
  /** The DevTools id of the tab the bot's agent-browser session is pinned to. */
  readonly target: string;
  /** The page it showed when Chrome was last closed by a save: where it opens again. */
  readonly url?: string;
};

/** Each bot's screen, by conversation id: this object's storage. */
export interface ScreenStore {
  get(bot: number): Screen | undefined;
  set(bot: number, screen: Screen): void;
  delete(bot: number): void;
  list(): readonly (Screen & { readonly bot: number })[];
  clear(): void;
}

/** A screen as the take-over page lists it. */
export type ScreenSummary = { readonly bot: number; readonly url: string; readonly title: string };

/** What the browser needs from its Durable Object and its container. */
export interface BrowserHost {
  now(): number;
  setAlarm(at: number): Promise<void>;
  running(): boolean;
  /**
   * Starts the container; it runs the screen and Voxl, and Chrome once `browser start` says so. `key` is what the
   * container's own saves carry when it hands its profile over ({@link BrowserCore.handOver}).
   */
  start(key: string): Promise<void>;
  /** Stops the container: SIGTERM, then a hard stop if it is still running after a while. */
  stop(): Promise<void>;
  /** Runs the image's `browser` script, or another command, in the running container. */
  exec(command: readonly string[], stdin?: readonly Uint8Array[]): Promise<BrowserExecResult>;
  /** A request to Voxl, on the container's port 6901. */
  screen(request: Request): Promise<Response>;
  /** A connection to the running Chrome's DevTools, the whole browser's. */
  devtools(): Promise<DevtoolsSocket>;
  readonly profile: ProfileStore;
  readonly demonstration: DemonstrationStore;
  readonly screens: ScreenStore;
}

export type BrowserStatus = {
  readonly running: boolean;
  /** The saved profile: when, and how large. */
  readonly saved?: { readonly at: number; readonly bytes: number };
  /** The demonstration being recorded: when it started, and how many steps it has. */
  readonly recording?: {
    readonly startedAt: number;
    readonly steps: number;
    /** The bot whose screen it is recorded on. */
    readonly bot?: number;
  };
  /**
   * A demonstration stopped but not yet handed to its bot, as a hand-off that failed leaves it: the next stop hands
   * it over, and a cancel drops it.
   */
  readonly unsaved?: {
    readonly startedAt: number;
    readonly steps: number;
    readonly bot?: number;
  };
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** The agent-browser session a bot drives its screen with. */
const session = (bot: number): string => `bot${bot}`;

/** A page of Chrome's, as `browser tabs` lists it. */
type Tab = {
  readonly id: string;
  readonly type: string;
  readonly url: string;
  readonly title?: string;
};

/** What `browser ab` prints when the bot has no screen open in this Chrome (browser/browser). */
const NO_SCREEN = "has no screen open";

/** Pages Chrome can open again: the web's. */
const reopenable = (url: string | undefined): url is string =>
  url !== undefined && /^https?:\/\//u.test(url);

function check(result: BrowserExecResult, what: string): BrowserExecResult {
  if (result.exitCode !== 0)
    throw new Error(
      `${what} failed (exit ${result.exitCode}): ${result.stderr || decoder.decode(result.stdout)}`.trim(),
    );
  return result;
}

export class BrowserCore {
  readonly #host: BrowserHost;
  /** Starts, saves, stops and resets, one at a time. */
  #lifecycle: Promise<unknown> = Promise.resolve();
  #using = 0;
  #lastUsed = 0;
  /** The recorder of the demonstration under way, while its connection lives. */
  #recorder: DemonstrationRecorder | undefined;
  /** Each bot's calls, one at a time: the last one queued. */
  readonly #bots = new Map<number, Promise<unknown>>();

  constructor(host: BrowserHost) {
    this.#host = host;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(operation, operation);
    this.#lifecycle = result.catch(() => undefined);
    return result;
  }

  /** The container running, the profile restored and Chrome open. Runs inside `#serial`. */
  async #ensure({ chrome }: { readonly chrome: boolean } = { chrome: true }): Promise<void> {
    if (!this.#host.running()) {
      // A container that stopped on its own may still hand over what it had: not once a new one starts.
      this.#host.profile.setKey(undefined);
      const key = crypto.randomUUID();
      await this.#host.start(key);
      const saved = this.#host.profile.read();
      if (saved !== undefined) {
        try {
          check(await this.#host.exec(["browser", "restore"], saved), "Restoring the profile");
        } catch (error) {
          // A container that did not take the saved profile must not run on: its next save would put an empty
          // profile in place of the saved sign-ins. The next use starts a new container and restores again. Its
          // key was never taken, so what it hands over as it stops is refused for the same reason.
          await this.#host.stop();
          throw error;
        }
      }
      this.#host.profile.setKey(key);
    }
    // On every use, not once per container: a person can close Chrome from the screen. It starts Chrome only when
    // Chrome is not running, and answers at once when it is.
    if (chrome) check(await this.#host.exec(["browser", "start"]), "Starting Chrome");
  }

  /** Runs `work` after the bot's calls before it: a bot uses its screen one call at a time. */
  #turn<T>(bot: number, work: () => Promise<T>): Promise<T> {
    const before = this.#bots.get(bot) ?? Promise.resolve();
    const result = before.then(work, work);
    const settled = result.catch(() => undefined);
    this.#bots.set(bot, settled);
    void settled.then(() => {
      if (this.#bots.get(bot) === settled) this.#bots.delete(bot);
    });
    return result;
  }

  async #tabs(): Promise<Tab[]> {
    const listed = check(await this.#host.exec(["browser", "tabs"]), "Listing the tabs");
    return (JSON.parse(decoder.decode(listed.stdout)) as Tab[]).filter(
      (tab) => tab.type === "page",
    );
  }

  /**
   * Makes `tab` the bot's screen, or opens it a window of its own, its agent-browser session pinned to it, on the page
   * `url` when Chrome can open it. Runs on the open browser, in the bot's turn.
   */
  async #open(bot: number, url?: string, tab?: string): Promise<string> {
    const opened = check(
      await this.#host.exec([
        "browser",
        "screen",
        session(bot),
        ...(tab === undefined ? [] : [tab]),
      ]),
      "Opening the bot's screen",
    );
    const target = decoder.decode(opened.stdout).trim();
    this.#host.screens.set(bot, { target });
    if (reopenable(url)) await this.#host.exec(["browser", "ab", session(bot), "open", url]);
    return target;
  }

  /** The bot's tab, open in Chrome now: opened again when Chrome has it no more. In the bot's turn. */
  async #screen(bot: number): Promise<string> {
    const screen = this.#host.screens.get(bot);
    if (screen !== undefined && (await this.#tabs()).some((tab) => tab.id === screen.target))
      return screen.target;
    return this.#open(bot, screen?.url);
  }

  /** Runs `work` on the open browser; it is not stopped meanwhile, and its idle clock restarts afterwards. */
  #use<T>(work: () => Promise<T>): Promise<T> {
    return this.#touch(async () => {
      await this.#serial(() => this.#ensure());
      return work();
    });
  }

  /** Counts `work` as use: the idle stop waits for it, and its clock restarts afterwards. */
  async #touch<T>(work: () => Promise<T>): Promise<T> {
    this.#using++;
    try {
      return await work();
    } finally {
      this.#using--;
      this.#lastUsed = this.#host.now();
      // While a demonstration records, the next look is the recorder's check, which reconnects a recorder a closed
      // Chrome or a restart of this object dropped; otherwise it is the idle stop.
      await this.#host.setAlarm(
        this.#lastUsed + (this.#recording() ? RECORDING_CHECK_MS : BROWSER_IDLE_STOP_MS),
      );
    }
  }

  /** Whether a demonstration started, was not stopped, and its ten minutes have not run out. */
  #recording(): boolean {
    const started = this.#host.demonstration.started();
    return (
      started !== undefined &&
      this.#host.demonstration.ended() === undefined &&
      this.#host.now() < started + MAX_DEMONSTRATION_MS
    );
  }

  /**
   * Connects a recorder to the running Chrome for the demonstration under way, unless one is connected. It records the
   * screen of the bot it is for, and what the person opens from it, not another bot's work in its own window.
   */
  async #attach(): Promise<void> {
    const started = this.#host.demonstration.started();
    if (started === undefined || this.#recorder !== undefined || !this.#recording()) return;
    // Recordings made before per-bot screens belong to Main’s screen.
    const bot = this.#host.demonstration.bot() ?? ROOT_CONVERSATION_ID;
    const recorder = new DemonstrationRecorder(
      await this.#host.devtools(),
      this.#host.demonstration,
      {
        now: () => this.#host.now(),
        until: started + MAX_DEMONSTRATION_MS,
        screen: () => this.#host.screens.get(bot)?.target,
      },
    );
    this.#recorder = recorder;
    void recorder.closed.then(() => {
      if (this.#recorder === recorder) this.#recorder = undefined;
    });
    await recorder.start();
  }

  /** Ends the recorder's connection; what it recorded stays kept. */
  #detach(): void {
    this.#recorder?.close();
    this.#recorder = undefined;
  }

  /**
   * Starts recording a demonstration of the person's for the bot `bot`: what they do on its screen, which comes to the
   * front, from now on, for ten minutes at most. A demonstration under way goes on; one whose time ran out is
   * forgotten for the new one.
   */
  record(bot: number): Promise<{ readonly startedAt: number }> {
    return this.#use(async () => {
      await this.#turn(bot, async () => this.#front(await this.#screen(bot)));
      if (!this.#recording()) {
        this.#detach();
        this.#host.demonstration.begin(this.#host.now(), bot);
      }
      await this.#attach();
      return { startedAt: this.#host.demonstration.started() ?? this.#host.now() };
    });
  }

  /**
   * Stops the demonstration and hands it over: its steps, and its pictures with a last one of the page the person was
   * on. `undefined` when none was recorded. It stays kept, stopped, until {@link forgetRecording} says the bot has it,
   * so a hand-off that failed is made again from the same demonstration by the next stop. With `startedAt`, only the
   * demonstration that started then: another one, started since, stays as it is and the answer is `undefined`.
   */
  stopRecording(
    startedAt?: number,
  ): Promise<(Demonstration & { readonly bot?: number }) | undefined> {
    return this.#touch(async () => {
      if (startedAt !== undefined && this.#host.demonstration.started() !== startedAt)
        return undefined;
      const recorder = this.#recorder;
      this.#recorder = undefined;
      if (recorder !== undefined)
        await Promise.race([recorder.stop(), wait(LAST_FRAME_MS).then(() => recorder.close())]);
      const kept = this.#host.demonstration.read();
      if (kept === undefined) return undefined;
      this.#host.demonstration.end(this.#host.now());
      const bot = this.#host.demonstration.bot();
      return {
        ...kept,
        endedAt: this.#host.demonstration.ended() ?? this.#host.now(),
        ...(bot === undefined ? {} : { bot }),
      };
    });
  }

  /**
   * Drops the demonstration that started at `startedAt`, recording or kept, without handing it to anyone: a person's
   * Cancel. Another one, started since, stays as it is. True when it was dropped.
   */
  cancelRecording(startedAt: number): Promise<boolean> {
    return this.#touch(async () => {
      if (this.#host.demonstration.started() !== startedAt) return false;
      const recorder = this.#recorder;
      this.#recorder = undefined;
      if (recorder !== undefined)
        await Promise.race([recorder.stop(), wait(LAST_FRAME_MS).then(() => recorder.close())]);
      this.#host.demonstration.clear();
      return true;
    });
  }

  /** Forgets the demonstration that started at `startedAt`, once the bot has it; a newer one stays. */
  forgetRecording(startedAt: number): Promise<void> {
    return this.#serial(async () => {
      if (this.#host.demonstration.started() === startedAt) this.#host.demonstration.clear();
    });
  }

  /**
   * Keeps a profile the running container hands over on its own (browser/start.sh): as it stops on a signal this
   * object did not send, and every five minutes while it changes. Taken only under the key this object gave that
   * container, once it held the saved profile, and until this object stops or resets it: so a web page that posts to
   * the same address, a container that stops after a reset, and one that never took the saved profile cannot put
   * their profile in place of the sign-ins. True when it was kept.
   */
  handOver(key: string, profile: Uint8Array): boolean {
    if (key !== this.#host.profile.key()) return false;
    this.#host.profile.write(profile, this.#host.now());
    return true;
  }

  /** Closes Chrome cleanly and keeps its profile. Runs inside `#serial`, on a running container. */
  async #save(): Promise<void> {
    await this.#remember();
    const result = check(await this.#host.exec(["browser", "save"]), "Saving the profile");
    this.#host.profile.write(result.stdout, this.#host.now());
  }

  /** Keeps the page each screen shows, for it to open on again once Chrome is back. On a running container. */
  async #remember(): Promise<void> {
    let tabs: Tab[];
    try {
      tabs = await this.#tabs();
    } catch {
      // A Chrome that does not answer is saved all the same; its screens open on a blank page again.
      return;
    }
    for (const { bot, ...screen } of this.#host.screens.list()) {
      const url = tabs.find((tab) => tab.id === screen.target)?.url;
      if (reopenable(url)) this.#host.screens.set(bot, { ...screen, url });
    }
  }

  /**
   * Runs agent-browser on the bot's screen: its output, and whether it succeeded. A bot without a screen open in this
   * Chrome gets one, on the page it last showed, and the command runs there.
   */
  run(bot: number, args: readonly string[]): Promise<{ exitCode: number; output: string }> {
    return this.#use(() =>
      this.#turn(bot, async () => {
        const ab = async () => {
          const result = await this.#host.exec(["browser", "ab", session(bot), ...args]);
          const output = [decoder.decode(result.stdout), result.stderr].filter(Boolean).join("\n");
          return { exitCode: result.exitCode, output: output.trim() };
        };
        let result = await ab();
        // No screen in this Chrome, or a tab that closed under a running command: the bot gets one, and the command
        // runs there.
        const before = this.#host.screens.get(bot);
        if (
          result.exitCode !== 0 &&
          (result.output.includes(NO_SCREEN) || result.output.includes("tab_gone"))
        ) {
          await this.#open(bot, before?.url);
          result = await ab();
        }
        // A switch of tabs makes the one switched to the bot's screen.
        if (args[0] === "tab" && args.length > 1 && result.exitCode === 0) await this.#follow(bot);
        // A bot that had a screen is told it opened again: a page it had is gone, or back.
        const reopened =
          before !== undefined && before.target !== this.#host.screens.get(bot)?.target;
        if (!reopened || args[0] === "tab") return result;
        const url = before.url;
        const on = reopenable(url) ? url : "a blank page";
        return {
          ...result,
          output: `(The browser had closed your screen; it opened again on ${on}.)\n${result.output}`,
        };
      }),
    );
  }

  /** Keeps the tab the bot's session is on now as its screen. */
  async #follow(bot: number): Promise<void> {
    const listed = await this.#host.exec(["browser", "ab", session(bot), "--json", "tab", "list"]);
    if (listed.exitCode !== 0) return;
    const active = (
      JSON.parse(decoder.decode(listed.stdout)) as {
        readonly data?: { readonly tabs?: readonly { active: boolean; targetId: string }[] };
      }
    ).data?.tabs?.find((tab) => tab.active)?.targetId;
    if (active !== undefined && active !== this.#host.screens.get(bot)?.target)
      await this.#open(bot, undefined, active);
  }

  /** The DevTools id of the bot's screen, the page it and a person watching it see: how the vault fills a login. */
  page(bot: number): Promise<string> {
    return this.#use(() => this.#turn(bot, () => this.#screen(bot)));
  }

  /**
   * One DevTools command on the tab `page` (from {@link page}), as the vault fills a login: its result. The message
   * goes to the container on stdin, so what it types is never in a command's arguments.
   */
  cdp(page: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.#use(() => this.#cdp(page, method, params));
  }

  /** {@link cdp}, on the open browser. */
  async #cdp(page: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const sent = check(
      await this.#host.exec(
        ["browser", "cdp", page],
        [encoder.encode(`${JSON.stringify({ id: 1, method, params })}\n`)],
      ),
      `The DevTools command ${method}`,
    );
    const answer = JSON.parse(decoder.decode(sent.stdout)) as {
      readonly result?: unknown;
      readonly error?: { readonly message: string };
    };
    if (answer.error !== undefined) throw new Error(`${method}: ${answer.error.message}`);
    return answer.result;
  }

  /** The bot's screen, its page as a person sees it, as a PNG. */
  screenshot(bot: number): Promise<Uint8Array> {
    return this.#use(() =>
      this.#turn(bot, async () => {
        const shot = await this.#cdp(await this.#screen(bot), "Page.captureScreenshot", {
          format: "png",
        });
        const data =
          typeof shot === "object" && shot !== null ? Reflect.get(shot, "data") : undefined;
        if (typeof data !== "string") throw new Error("Chrome took no picture of the page");
        return Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
      }),
    );
  }

  /**
   * A still of the bot's screen for a person glancing at it, as a JPEG; `undefined` while the browser is not running,
   * the bot has no screen or its tab is gone. A glance never starts the browser, opens a screen or counts as use, so a
   * person watching the preview does not keep an idle browser running.
   */
  async still(bot: number): Promise<Uint8Array | undefined> {
    const screen = this.#host.screens.get(bot);
    if (screen === undefined || !this.#host.running()) return undefined;
    return this.#turn(bot, async () => {
      try {
        if (!(await this.#tabs()).some((tab) => tab.id === screen.target)) return undefined;
        const shot = await this.#cdp(screen.target, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
        });
        const data =
          typeof shot === "object" && shot !== null ? Reflect.get(shot, "data") : undefined;
        return typeof data === "string"
          ? Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
          : undefined;
      } catch {
        // A Chrome that is starting, closing or hung has no picture to give; the preview says so and looks again.
        return undefined;
      }
    });
  }

  /** Brings the tab to the front of the X screen: its window up, itself its window's shown tab. */
  async #front(target: string): Promise<void> {
    await this.#cdp(target, "Page.bringToFront");
  }

  /**
   * Puts the bot's screen in front, where a person watching the computer sees it: opened again if Chrome closed it, and
   * opened blank for a bot that never browsed, so the person never acts on another bot's page in its place.
   */
  show(bot: number): Promise<void> {
    return this.#use(() => this.#turn(bot, async () => this.#front(await this.#screen(bot))));
  }

  /** The bots' screens, with the page each shows; one Chrome has no more lists the page it opens on again. */
  async screens(): Promise<ScreenSummary[]> {
    const tabs = this.#host.running() ? await this.#tabs().catch(() => []) : [];
    return this.#host.screens.list().map(({ bot, target, url }) => {
      const tab = tabs.find((each) => each.id === target);
      return { bot, url: tab?.url ?? url ?? "about:blank", title: tab?.title ?? "" };
    });
  }

  /** Closes the bot's screen, as its conversation closes: its tab, and its agent-browser session. */
  async close(bot: number): Promise<void> {
    // A demonstration of the closed chat's screen, under way or not yet handed over, has no bot left to take it.
    const started = this.#host.demonstration.started();
    if (started !== undefined && this.#host.demonstration.bot() === bot)
      await this.cancelRecording(started);
    return this.#turn(bot, () =>
      this.#serial(async () => {
        const screen = this.#host.screens.get(bot);
        this.#host.screens.delete(bot);
        // A stopped browser is not started to close a tab it no longer has.
        if (screen === undefined || !this.#host.running()) return;
        await this.#host.exec(["browser", "close", session(bot), screen.target]);
      }),
    );
  }

  /**
   * A request of Voxl's viewer: its page, its scripts and its stream (a WebSocket). The screen does not wait for
   * Chrome: a person opens it to see what went wrong, a Chrome that hangs or was closed included, and recovers it
   * with Restart. Opening the page does start a Chrome that is not running.
   */
  view(request: Request): Promise<Response> {
    return this.#touch(async () => {
      await this.#serial(() => this.#ensure({ chrome: false }));
      if (new URL(request.url).pathname === "/") {
        const started = await this.#host.exec(["browser", "start"]);
        if (started.exitCode !== 0)
          console.warn(`The screen opens without Chrome: ${started.stderr.trim()}`);
      }
      return this.#host.screen(request);
    });
  }

  /** Closes Chrome, keeping its profile, and opens it again: the way out of a page or a browser that hangs. */
  restart(): Promise<void> {
    return this.#touch(() =>
      this.#serial(async () => {
        if (this.#host.running()) await this.#save();
        await this.#ensure();
      }),
    );
  }

  /** Saves the profile and stops the container. The next use starts it again, signed in as before. */
  stop(): Promise<void> {
    return this.#serial(async () => {
      if (!this.#host.running()) return;
      this.#detach();
      try {
        await this.#save();
        // Saved: what the container hands over as it stops is no newer, and is not taken. After a save that failed,
        // its own save on the signal is still taken.
        this.#host.profile.setKey(undefined);
      } finally {
        // A save that failed keeps the profile saved before it; the container stops all the same, so a browser that
        // cannot be saved does not run, and cost, forever.
        await this.#host.stop();
        this.#host.profile.setKey(undefined);
      }
    });
  }

  /** Forgets every sign-in: stops the container without saving and deletes the saved profile. */
  reset(): Promise<void> {
    return this.#serial(async () => {
      this.#detach();
      // Before the stop: the container saves its profile as it stops, and a reset keeps none of it.
      this.#host.profile.setKey(undefined);
      if (this.#host.running()) await this.#host.stop();
      this.#host.profile.clear();
      this.#host.demonstration.clear();
      this.#host.screens.clear();
    });
  }

  status(): BrowserStatus {
    const saved = this.#host.profile.saved();
    const started = this.#host.demonstration.started();
    const bot = this.#host.demonstration.bot();
    const demonstration =
      started === undefined
        ? undefined
        : {
            startedAt: started,
            steps: this.#host.demonstration.counts().steps,
            ...(bot === undefined ? {} : { bot }),
          };
    return {
      running: this.#host.running(),
      ...(saved === undefined ? {} : { saved }),
      ...(demonstration === undefined
        ? {}
        : this.#host.demonstration.ended() === undefined
          ? { recording: demonstration }
          : { unsaved: demonstration }),
    };
  }

  /** Stops a browser nobody used or watched for `BROWSER_IDLE_STOP_MS`. */
  async alarm(): Promise<void> {
    if (!this.#host.running()) return;
    const now = this.#host.now();
    // A demonstration under way is use: its recorder is connected again after a restart of this object, and looked at
    // again soon.
    if (this.#recording()) {
      try {
        await this.#attach();
      } finally {
        this.#lastUsed = now;
        await this.#host.setAlarm(now + RECORDING_CHECK_MS);
      }
      return;
    }
    if (this.#using > 0 || now - this.#lastUsed < BROWSER_IDLE_STOP_MS) {
      await this.#host.setAlarm(Math.max(now, this.#lastUsed) + BROWSER_IDLE_STOP_MS);
      return;
    }
    // A person watching the screen is use too, though they send this object nothing while the stream runs.
    if ((await this.#viewers()) > 0) {
      this.#lastUsed = now;
      await this.#host.setAlarm(now + BROWSER_IDLE_STOP_MS);
      return;
    }
    await this.stop();
  }

  async #viewers(): Promise<number> {
    try {
      const response = await this.#host.screen(new Request("http://localhost/stats"));
      if (!response.ok) return 0;
      const stats: unknown = await response.json();
      const clients =
        typeof stats === "object" && stats !== null
          ? (stats as { clients?: unknown }).clients
          : undefined;
      return Array.isArray(clients) ? clients.length : 0;
    } catch {
      // A screen that does not answer has nobody watching it.
      return 0;
    }
  }
}
