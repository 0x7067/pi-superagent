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
 */

import {
  type Demonstration,
  type DemonstrationSink,
  DemonstrationRecorder,
  type DevtoolsSocket,
  MAX_DEMONSTRATION_MS,
} from "./browser-record.ts";

/** A browser nobody has used, or watched, for this long is stopped, as the Linux sandbox is. */
export const BROWSER_IDLE_STOP_MS = 10 * 60_000;
/** While a demonstration records, the browser looks this often that its recorder is still connected. */
export const RECORDING_CHECK_MS = 30_000;
/** How long a stop waits for the last picture of a demonstration. */
const LAST_FRAME_MS = 5_000;

/** Where a demonstration is kept while it records: this object's storage, so a restart of the object keeps it. */
export interface DemonstrationStore extends DemonstrationSink {
  /** When the demonstration kept now started; `undefined` when none is kept. */
  started(): number | undefined;
  /** Forgets any demonstration kept, and starts keeping one. */
  begin(at: number): void;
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
}

export type BrowserStatus = {
  readonly running: boolean;
  /** The saved profile: when, and how large. */
  readonly saved?: { readonly at: number; readonly bytes: number };
  /** The demonstration being recorded: when it started, and how many steps it has. */
  readonly recording?: { readonly startedAt: number; readonly steps: number };
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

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

  /** Connects a recorder to the running Chrome for the demonstration under way, unless one is connected. */
  async #attach(): Promise<void> {
    const started = this.#host.demonstration.started();
    if (started === undefined || this.#recorder !== undefined || !this.#recording()) return;
    const recorder = new DemonstrationRecorder(
      await this.#host.devtools(),
      this.#host.demonstration,
      {
        now: () => this.#host.now(),
        until: started + MAX_DEMONSTRATION_MS,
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
   * Starts recording a demonstration of the person's: what they do in the browser from now on, for ten minutes at
   * most. A demonstration under way goes on; one whose time ran out is forgotten for the new one.
   */
  record(): Promise<{ readonly startedAt: number }> {
    return this.#use(async () => {
      if (!this.#recording()) {
        this.#detach();
        this.#host.demonstration.begin(this.#host.now());
      }
      await this.#attach();
      return { startedAt: this.#host.demonstration.started() ?? this.#host.now() };
    });
  }

  /**
   * Stops the demonstration and hands it over: its steps, and its pictures with a last one of the page the person was
   * on. `undefined` when none was recorded. It stays kept, stopped, until {@link forgetRecording} says the bot has it,
   * so a hand-off that failed is made again from the same demonstration by the next stop.
   */
  stopRecording(): Promise<Demonstration | undefined> {
    return this.#touch(async () => {
      const recorder = this.#recorder;
      this.#recorder = undefined;
      if (recorder !== undefined)
        await Promise.race([recorder.stop(), wait(LAST_FRAME_MS).then(() => recorder.close())]);
      const kept = this.#host.demonstration.read();
      if (kept === undefined) return undefined;
      this.#host.demonstration.end(this.#host.now());
      return { ...kept, endedAt: this.#host.demonstration.ended() ?? this.#host.now() };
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
    const result = check(await this.#host.exec(["browser", "save"]), "Saving the profile");
    this.#host.profile.write(result.stdout, this.#host.now());
  }

  /** Runs agent-browser on the open browser: its output, and whether it succeeded. */
  run(args: readonly string[]): Promise<{ exitCode: number; output: string }> {
    return this.#use(async () => {
      const result = await this.#host.exec(["browser", "ab", ...args]);
      const output = [decoder.decode(result.stdout), result.stderr].filter(Boolean).join("\n");
      return { exitCode: result.exitCode, output: output.trim() };
    });
  }

  /**
   * The DevTools id of the tab agent-browser drives, the page the bots and a person watching see: the open page at the
   * address agent-browser reports, else the first page.
   */
  page(): Promise<string> {
    return this.#use(async () => {
      const at = decoder.decode((await this.#host.exec(["browser", "ab", "get", "url"])).stdout);
      const listed = check(await this.#host.exec(["browser", "tabs"]), "Listing the tabs");
      const pages = (
        JSON.parse(decoder.decode(listed.stdout)) as { id: string; type: string; url: string }[]
      ).filter((tab) => tab.type === "page");
      const page = pages.find((tab) => tab.url === at.trim()) ?? pages[0];
      if (page === undefined) throw new Error("The browser has no tab open");
      return page.id;
    });
  }

  /**
   * One DevTools command on the tab `page` (from {@link page}), as the vault fills a login: its result. The message
   * goes to the container on stdin, so what it types is never in a command's arguments.
   */
  cdp(page: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.#use(async () => {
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
    });
  }

  /** The whole screen as a person sees it, browser frame included, as a PNG. */
  screenshot(): Promise<Uint8Array> {
    return this.#use(async () => {
      const response = await this.#host.screen(new Request("http://localhost/screenshot"));
      if (!response.ok) throw new Error(`The screenshot failed: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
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
    });
  }

  status(): BrowserStatus {
    const saved = this.#host.profile.saved();
    const started = this.#host.demonstration.started();
    return {
      running: this.#host.running(),
      ...(saved === undefined ? {} : { saved }),
      ...(started === undefined || this.#host.demonstration.ended() !== undefined
        ? {}
        : {
            recording: { startedAt: started, steps: this.#host.demonstration.counts().steps },
          }),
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
