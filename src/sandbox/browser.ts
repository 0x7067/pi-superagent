import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  BrowserCore,
  type BrowserStatus,
  type DemonstrationStore,
  type ProfileStore,
  type ScreenStore,
  type ScreenSummary,
} from "./browser-core.ts";
import type {
  Demonstration,
  DemonstrationFrame,
  DemonstrationStep,
  DevtoolsSocket,
} from "./browser-record.ts";

/**
 * The container keeps running for this long after this object goes inactive: a backstop for the idle stop
 * (`BROWSER_IDLE_STOP_MS`), which saves the profile first. Cloudflare's own stop would not.
 */
const INACTIVITY_TIMEOUT_MS = 30 * 60_000;
/** How long Chrome, then the container, get to stop on SIGTERM before the container is destroyed. */
const STOP_GRACE_MS = 15_000;
/** How long one command may run in the container (`exec` has no deadline of its own). */
const EXEC_TIMEOUT_MS = 120_000;
/** Where the image relays Chrome's DevTools (browser/start.sh). */
const DEVTOOLS_PORT = 9223;
/** SQLite rows hold at most 2 MB: a profile is kept in chunks below that. */
const CHUNK_BYTES = 1_000_000;
/**
 * The address the container hands its profile to (browser/browser's `push`): no host on the internet, but an intercept
 * of the container's outbound HTTP that reaches {@link BrowserProfile}.
 */
const PROFILE_HOST = "profile.browser.internal";
/** The largest profile a container may hand over: an RPC argument is at most 32 MiB, and a saved one is about 2 MB. */
const MAX_HANDED_PROFILE_BYTES = 16 * 1024 * 1024;

/** The saved Chrome profile, in this object's SQLite storage. */
function sqlProfile(sql: SqlStorage): ProfileStore {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS browser_profile (seq INTEGER PRIMARY KEY, data BLOB NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS browser_profile_saved (at INTEGER NOT NULL, bytes INTEGER NOT NULL)",
  );
  sql.exec("CREATE TABLE IF NOT EXISTS browser_profile_key (key TEXT NOT NULL)");
  return {
    read: () => {
      // The chunks as stored, streamed to the container one after another: no second copy of the whole profile.
      const chunks = sql
        .exec<{ data: ArrayBuffer }>("SELECT data FROM browser_profile ORDER BY seq")
        .toArray()
        .map(({ data }) => new Uint8Array(data));
      return chunks.length === 0 ? undefined : chunks;
    },
    // Each `exec` outside a transaction commits on its own; the object's output gate holds every reply until all of
    // them are durable, and an object that fails in the middle restarts from what it had written before.
    write: (profile, at) => {
      sql.exec("DELETE FROM browser_profile");
      sql.exec("DELETE FROM browser_profile_saved");
      for (let seq = 0; seq * CHUNK_BYTES < profile.length; seq++)
        sql.exec(
          "INSERT INTO browser_profile (seq, data) VALUES (?, ?)",
          seq,
          profile.slice(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES).buffer,
        );
      sql.exec("INSERT INTO browser_profile_saved (at, bytes) VALUES (?, ?)", at, profile.length);
    },
    clear: () => {
      sql.exec("DELETE FROM browser_profile");
      sql.exec("DELETE FROM browser_profile_saved");
    },
    saved: () =>
      sql
        .exec<{ at: number; bytes: number }>("SELECT at, bytes FROM browser_profile_saved")
        .toArray()[0],
    key: () => sql.exec<{ key: string }>("SELECT key FROM browser_profile_key").toArray()[0]?.key,
    setKey: (key) => {
      sql.exec("DELETE FROM browser_profile_key");
      if (key !== undefined) sql.exec("INSERT INTO browser_profile_key (key) VALUES (?)", key);
    },
  };
}

/** Each bot's screen, in this object's SQLite storage: a row a bot. */
function sqlScreens(sql: SqlStorage): ScreenStore {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS browser_screen (bot INTEGER PRIMARY KEY, target TEXT NOT NULL, url TEXT)",
  );
  type Row = { bot: number; target: string; url: string | null };
  const screen = ({ target, url }: Row) => ({ target, ...(url === null ? {} : { url }) });
  return {
    get: (bot) => {
      const row = sql.exec<Row>("SELECT * FROM browser_screen WHERE bot = ?", bot).toArray()[0];
      return row === undefined ? undefined : screen(row);
    },
    set: (bot, { target, url }) => {
      sql.exec(
        "INSERT OR REPLACE INTO browser_screen (bot, target, url) VALUES (?, ?, ?)",
        bot,
        target,
        url ?? null,
      );
    },
    delete: (bot) => {
      sql.exec("DELETE FROM browser_screen WHERE bot = ?", bot);
    },
    list: () =>
      sql
        .exec<Row>("SELECT * FROM browser_screen ORDER BY bot")
        .toArray()
        .map((row) => ({ bot: row.bot, ...screen(row) })),
    clear: () => {
      sql.exec("DELETE FROM browser_screen");
    },
  };
}

/** The demonstration being recorded, in this object's SQLite storage: a step a row, a picture a row. */
function sqlDemonstration(sql: SqlStorage): DemonstrationStore {
  sql.exec("CREATE TABLE IF NOT EXISTS demonstration (started_at INTEGER NOT NULL)");
  // The bot whose screen it is made on: a table of its own, as the first table predates it.
  sql.exec("CREATE TABLE IF NOT EXISTS demonstration_bot (bot INTEGER NOT NULL)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS demonstration_step (seq INTEGER PRIMARY KEY AUTOINCREMENT, step TEXT NOT NULL)",
  );
  // When it was stopped: a row once it is, so it is kept for its hand-off and nothing more is recorded into it.
  sql.exec("CREATE TABLE IF NOT EXISTS demonstration_end (ended_at INTEGER NOT NULL)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS demonstration_frame (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, url TEXT NOT NULL, jpeg BLOB NOT NULL)",
  );
  const clear = () => {
    sql.exec("DELETE FROM demonstration");
    sql.exec("DELETE FROM demonstration_bot");
    sql.exec("DELETE FROM demonstration_end");
    sql.exec("DELETE FROM demonstration_step");
    sql.exec("DELETE FROM demonstration_frame");
  };
  const started = () =>
    sql.exec<{ started_at: number }>("SELECT started_at FROM demonstration").toArray()[0]
      ?.started_at;
  const ended = () =>
    sql.exec<{ ended_at: number }>("SELECT ended_at FROM demonstration_end").toArray()[0]?.ended_at;
  return {
    started,
    ended,
    end: (at) => {
      if (started() !== undefined && ended() === undefined)
        sql.exec("INSERT INTO demonstration_end (ended_at) VALUES (?)", at);
    },
    begin: (at, bot) => {
      clear();
      sql.exec("INSERT INTO demonstration (started_at) VALUES (?)", at);
      sql.exec("INSERT INTO demonstration_bot (bot) VALUES (?)", bot);
    },
    bot: () => sql.exec<{ bot: number }>("SELECT bot FROM demonstration_bot").toArray()[0]?.bot,
    step: (step) => {
      sql.exec("INSERT INTO demonstration_step (step) VALUES (?)", JSON.stringify(step));
    },
    frame: (frame) => {
      sql.exec(
        "INSERT INTO demonstration_frame (at, url, jpeg) VALUES (?, ?, ?)",
        frame.at,
        frame.url,
        frame.jpeg.slice().buffer,
      );
    },
    counts: () => ({
      steps: sql.exec<{ n: number }>("SELECT count(*) AS n FROM demonstration_step").one().n,
      frames: sql.exec<{ n: number }>("SELECT count(*) AS n FROM demonstration_frame").one().n,
    }),
    read: (): Omit<Demonstration, "endedAt"> | undefined => {
      const startedAt = started();
      if (startedAt === undefined) return undefined;
      const steps = sql
        .exec<{ step: string }>("SELECT step FROM demonstration_step ORDER BY seq")
        .toArray()
        .map(({ step }) => JSON.parse(step) as DemonstrationStep);
      const frames = sql
        .exec<{ at: number; url: string; jpeg: ArrayBuffer }>(
          "SELECT at, url, jpeg FROM demonstration_frame ORDER BY seq",
        )
        .toArray()
        .map(({ at, url, jpeg }): DemonstrationFrame => ({ at, url, jpeg: new Uint8Array(jpeg) }));
      return { startedAt, steps, frames };
    },
    clear,
  };
}

/** Bytes kept in chunks, as one stream. */
function chunked(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream({
    pull: (controller) => {
      const chunk = chunks[next++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The bot a call names when it names none: the main chat's. Compatibility, to remove once no agent Worker from before
 * screens per bot runs: this Worker deploys before the agent's, and a rollback of the agent's leaves this one, so for a
 * while an agent Worker that calls `run(args)`, `screenshot()`, `page()` and `record()` without a bot reaches it.
 */
const MAIN_BOT = 1;

/**
 * The workspace's browser: one per workspace, named after the session as its Nimbus computer is
 * (`computerId(sessionKey)`), shared by all its bots. The container (browser/Dockerfile) runs Chrome on an X screen and
 * Voxl streaming that screen; each bot drives a window of its own with agent-browser over CDP inside the container,
 * and a person watches and takes over through Voxl's viewer, which only this object reaches (`getTcpPort`), behind the
 * app's own sign-in. See `BrowserCore` for how the profile outlives the container, and how each bot keeps its screen.
 */
export class BrowserComputer extends DurableObject<Env> {
  readonly #core: BrowserCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container === undefined) throw new Error("BrowserComputer has no container");
    // The timeout belongs to this instance of the object: one that wakes on a running container sets it again.
    if (container.running)
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    this.#core = new BrowserCore({
      now: () => Date.now(),
      setAlarm: (at) => ctx.storage.setAlarm(at),
      running: () => container.running,
      start: async (key) => {
        const image = container.images.browser;
        if (image === undefined) throw new Error("No browser image is configured");
        // The container hands its profile over on its own as it stops, and while it runs: to this object, through an
        // intercept that lasts as long as the container. Its key reaches only the container's root (browser/start.sh).
        const exports = ctx.exports as unknown as {
          readonly BrowserProfile: (options: { props: BrowserProfileProps }) => Fetcher;
        };
        await container.interceptOutboundHttp(
          PROFILE_HOST,
          exports.BrowserProfile({ props: { object: ctx.id.toString() } }),
        );
        // 1 vCPU and 6 GiB: Chrome renders in software, and a busy page takes a core (docs/research/voxl-spike.md).
        container.start({
          image,
          instance: "standard-2",
          enableInternet: true,
          env: { PROFILE_KEY: key, PROFILE_URL: `http://${PROFILE_HOST}/profile` },
        });
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      },
      stop: async () => {
        container.signal(15);
        await Promise.race([container.monitor().catch(() => undefined), wait(STOP_GRACE_MS)]);
        if (container.running) await container.destroy("The browser did not stop in time");
      },
      exec: async (command, stdin) => {
        // The deadline ends with the command: a signal that fires at a process that already exited throws inside
        // the runtime, so it is an abort of our own, cleared once the command is done.
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), EXEC_TIMEOUT_MS);
        try {
          const process = await container.exec([...command], {
            ...(stdin === undefined ? {} : { stdin: chunked(stdin) }),
            signal: deadline.signal,
          });
          const output = await process.output();
          return {
            exitCode: output.exitCode,
            stdout: new Uint8Array(output.stdout),
            stderr: new TextDecoder().decode(output.stderr),
          };
        } finally {
          clearTimeout(timer);
        }
      },
      screen: (request) => container.getTcpPort(6901).fetch(request),
      // Chrome's DevTools listen on the container's loopback only; the image relays them to port 9223, which only this
      // object reaches. Chrome answers a Host of localhost.
      devtools: async () => {
        const port = container.getTcpPort(DEVTOOLS_PORT);
        const version = await port.fetch(new Request("http://localhost/json/version"));
        if (!version.ok)
          throw new Error(`Chrome's DevTools did not answer: HTTP ${version.status}`);
        const { webSocketDebuggerUrl } = (await version.json()) as {
          webSocketDebuggerUrl?: string;
        };
        if (webSocketDebuggerUrl === undefined) throw new Error("Chrome named no DevTools socket");
        const upgraded = await port.fetch(
          new Request(`http://localhost${new URL(webSocketDebuggerUrl).pathname}`, {
            headers: { Upgrade: "websocket" },
          }),
        );
        const socket = upgraded.webSocket;
        if (socket === null || socket === undefined)
          throw new Error(`Chrome's DevTools refused the socket: HTTP ${upgraded.status}`);
        socket.accept();
        return socket as unknown as DevtoolsSocket;
      },
      profile: sqlProfile(ctx.storage.sql),
      demonstration: sqlDemonstration(ctx.storage.sql),
      screens: sqlScreens(ctx.storage.sql),
    });
  }

  /**
   * Voxl's viewer, for a person the agent Worker signed in: the request's path is Voxl's own (`/`, `/client.js`,
   * `/ws`). Voxl answers only for its own host and page, and the sign-in stays here.
   */
  override fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of ["Origin", "Cookie", "Authorization", "Cf-Access-Jwt-Assertion"])
      headers.delete(name);
    return this.#core.view(
      new Request(`http://localhost:6901${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body }),
      }),
    );
  }

  override alarm(): Promise<void> {
    return this.#core.alarm();
  }

  /**
   * Runs agent-browser on the screen of the bot `bot`, a conversation of the workspace's
   * (`agent-browser --session bot<bot> --cdp 9222 --pin-tab <args>`).
   */
  run(bot: number | string[], args: string[] = []): Promise<{ exitCode: number; output: string }> {
    return Array.isArray(bot) ? this.#core.run(MAIN_BOT, bot) : this.#core.run(bot, args);
  }
  screenshot(bot = MAIN_BOT): Promise<Uint8Array> {
    return this.#core.screenshot(bot);
  }
  /** A still of the bot's screen, without starting the browser or opening a screen: `undefined` when there is none. */
  still(bot = MAIN_BOT): Promise<Uint8Array | undefined> {
    return this.#core.still(bot);
  }
  /** The bot's tab, and one DevTools command on it: how the vault fills a login (src/vault.ts). */
  page(bot = MAIN_BOT): Promise<string> {
    return this.#core.page(bot);
  }
  cdp(page: string, method: string, params?: Record<string, unknown>): Promise<unknown> {
    return this.#core.cdp(page, method, params);
  }
  /** Puts the bot's screen in front for a person watching, opening one for a bot that has none. */
  show(bot: number): Promise<void> {
    return this.#core.show(bot);
  }
  screens(): Promise<ScreenSummary[]> {
    return this.#core.screens();
  }
  /** Closes the bot's screen, as its conversation closes or is deleted. */
  close(bot: number): Promise<void> {
    return this.#core.close(bot);
  }
  restart(): Promise<void> {
    return this.#core.restart();
  }
  /** Starts recording the person's demonstration of a task on the bot's screen (src/sandbox/browser-record.ts). */
  record(bot = MAIN_BOT): Promise<{ readonly startedAt: number }> {
    return this.#core.record(bot);
  }
  /** Stops it and hands it over; `undefined` when nothing was recorded. It is kept until `forgetRecording`. */
  stopRecording(
    startedAt?: number,
  ): Promise<(Demonstration & { readonly bot?: number }) | undefined> {
    return this.#core.stopRecording(startedAt);
  }
  /** Drops the demonstration that started at `startedAt` without handing it over; true when it was dropped. */
  cancelRecording(startedAt: number): Promise<boolean> {
    return this.#core.cancelRecording(startedAt);
  }
  /** Forgets the demonstration that started at `startedAt`, once the bot has it. */
  forgetRecording(startedAt: number): Promise<void> {
    return this.#core.forgetRecording(startedAt);
  }
  stop(): Promise<void> {
    return this.#core.stop();
  }
  /** A profile the running container handed over on its own, through {@link BrowserProfile}: true when kept. */
  handOver(key: string, profile: Uint8Array): boolean {
    return this.#core.handOver(key, profile);
  }
  reset(): Promise<void> {
    return this.#core.reset();
  }
  status(): BrowserStatus {
    return this.#core.status();
  }
}

/** Which object a container's profile goes to. */
export type BrowserProfileProps = { readonly object: string };

/**
 * Where a browser container's `POST http://profile.browser.internal/profile` arrives (browser/browser's `push`): the
 * profile, as a tar.gz, with the key its object gave it as a bearer token. It goes to that object, which keeps it only
 * under that key ({@link BrowserCore.handOver}): anything else in the container, a web page Chrome shows included, can
 * reach this address, but not the key.
 */
export class BrowserProfile extends WorkerEntrypoint<Env, BrowserProfileProps> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/profile")
      return new Response(null, { status: 404 });
    const key = /^Bearer (\S+)$/u.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (key === undefined) return new Response(null, { status: 401 });
    const declared = Number(request.headers.get("Content-Length"));
    if (!(declared > 0 && declared <= MAX_HANDED_PROFILE_BYTES))
      return new Response(null, { status: 413 });
    const profile = new Uint8Array(await request.arrayBuffer());
    if (profile.length !== declared) return new Response(null, { status: 400 });
    // `ctx.exports` is typed for the agent Worker's module (worker-configuration.d.ts); this is the sandbox Worker's.
    const namespace = (
      this.ctx.exports as unknown as {
        readonly BrowserComputer: DurableObjectNamespace<BrowserComputer>;
      }
    ).BrowserComputer;
    const object = namespace.get(namespace.idFromString(this.ctx.props.object));
    return new Response(null, { status: (await object.handOver(key, profile)) ? 204 : 403 });
  }
}
