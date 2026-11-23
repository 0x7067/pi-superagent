// The laptop connector (ADR 0003): it connects this machine to a pi-superagent workspace as one of its computers. It
// opens one outbound WebSocket with a device token and opens no port; the workspace asks over it, and the connector runs
// what it asks in the person's login shell and with their files, as the person's own user. It needs Node 22 or newer
// and nothing else. The Mac app runs this same file (app/app.ts), so there is one connector and one protocol
// (src/laptop/protocol.ts).
//
//   PI_SUPERAGENT_TOKEN=pst_… node laptop.mjs https://agent.example [--workspace <id>] [--name <name>]
//
// The token is a device token from Settings → Devices; revoking that device disconnects the machine. Without
// --workspace it joins the repository's workspace. The name is what bots pick the machine by, the host name unless
// --name gives another. Every call waits in the person's inbox until they approve it, unless an Auto Review rule
// allows it: that gate is the workspace's, and this file runs only what reaches it.
//
// Nothing from the workspace sets an environment variable here: commands get this machine's own environment, without
// the connector's token.
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, stat, lstat, writeFile } from "node:fs/promises";
import { arch, homedir, hostname, platform, release } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

export const PROTOCOL = 1;
const PING_EVERY_MS = 20_000;
/** As long as the workspace waits before it counts this machine offline (src/laptop/protocol.ts). */
const QUIET_AFTER_MS = 65_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** How long a finished command's result is kept for the workspace to read again, as after its restart. */
const KEEP_RESULT_MS = 60 * 60_000;
const TIMEOUT_EXIT_CODE = 124;
/** What the connector itself is configured with, which no command it runs inherits. */
const OWN_VARIABLES = [
  "PI_SUPERAGENT_TOKEN",
  "PI_SUPERAGENT_URL",
  "PI_SUPERAGENT_WORKSPACE",
  "PI_SUPERAGENT_MACHINE",
];

/** This machine's own environment, without the connector's settings: what every command runs with. */
export const commandEnvironment = (from = process.env) => {
  const env = { ...from };
  for (const name of OWN_VARIABLES) delete env[name];
  return env;
};

const osName = () => {
  if (platform() === "darwin") {
    try {
      const version = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
      return `macOS ${version} (${arch()})`;
    } catch {
      return `macOS (${arch()})`;
    }
  }
  return `${platform() === "linux" ? "Linux" : platform()} ${release()} (${arch()})`;
};

/** A host name as a bot writes it: `pedro-mbp`, not `Pedro's MacBook Pro.local`. */
export const machineName = (name) =>
  name
    .replace(/\.local$/iu, "")
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[^A-Za-z0-9]+/u, "")
    .slice(0, 64) || "laptop";

/** What this machine says of itself as it connects. */
export const hello = (name) => ({
  type: "hello",
  version: PROTOCOL,
  name: machineName(name ?? hostname()),
  os: osName(),
  shell: process.env.SHELL || "/bin/sh",
  home: homedir(),
});

/** Keeps the end of a stream: the part a person reads first is what a command wrote last. */
const capped = (text) => {
  const bytes = Buffer.from(text);
  return bytes.byteLength <= MAX_OUTPUT_BYTES
    ? text
    : `[${bytes.byteLength - MAX_OUTPUT_BYTES} bytes cut]\n${bytes.subarray(-MAX_OUTPUT_BYTES).toString()}`;
};

/** Runs one command in the person's login shell, in its own process group so a deadline ends all of it. */
export const run = (command, cwd, timeoutMs, env = commandEnvironment()) =>
  new Promise((resolve) => {
    const shell = env.SHELL || "/bin/sh";
    const child = spawn(shell, ["-lc", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // A character may span two chunks: the streams decode across them.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout = capped(stdout + chunk)));
    child.stderr.on("data", (chunk) => (stderr = capped(stderr + chunk)));
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: `${stderr}${error.message}\n` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : (code ?? (signal === null ? 1 : 128)),
        stdout,
        stderr: timedOut ? `${stderr}command timed out after ${timeoutMs}ms\n` : stderr,
      });
    });
  });

const kindOf = (info) =>
  info.isDirectory() ? "directory" : info.isSymbolicLink() ? "symlink" : "file";

const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";

/**
 * The calls the workspace makes, by operation: the answer to each, or a throw whose message the bot reads. `runs` holds
 * the commands started under a key, so the workspace can ask for one's result again after it restarts.
 */
export function createHandler({ log = () => {}, env = commandEnvironment() } = {}) {
  const runs = new Map();
  const forget = () => {
    const now = Date.now();
    for (const [key, entry] of runs)
      if (entry.state.status === "done" && now - entry.doneAt > KEEP_RESULT_MS) runs.delete(key);
  };
  return async (call) => {
    switch (call.op) {
      case "exec":
        log(`ran: ${call.command}`);
        return run(call.command, call.cwd, call.timeoutMs, env);
      case "start": {
        forget();
        if (runs.has(call.key)) return { started: false };
        log(`ran: ${call.command}`);
        const entry = { state: { status: "running", startedAt: Date.now() }, doneAt: 0 };
        runs.set(call.key, entry);
        void run(call.command, call.cwd, call.timeoutMs, env).then((result) => {
          entry.state = { status: "done", result };
          entry.doneAt = Date.now();
        });
        return { started: true };
      }
      case "result":
        return runs.get(call.key)?.state ?? { status: "unknown" };
      case "read": {
        let info;
        try {
          info = await stat(call.path);
        } catch (error) {
          if (missing(error)) return null;
          throw error;
        }
        if (info.isDirectory()) throw new Error(`${call.path} is a directory`);
        if (info.size > MAX_FILE_BYTES)
          throw new Error(
            `${call.path} is ${info.size} bytes; a laptop sends at most ${MAX_FILE_BYTES}`,
          );
        log(`read: ${call.path}`);
        return { base64: (await readFile(call.path)).toString("base64") };
      }
      case "write":
        log(`wrote: ${call.path}`);
        await mkdir(dirname(call.path), { recursive: true });
        await writeFile(call.path, Buffer.from(call.base64, "base64"));
        return null;
      case "mkdir":
        await mkdir(call.path, { recursive: true, mode: call.mode });
        return null;
      case "stat": {
        try {
          const info = await stat(call.path);
          return { kind: kindOf(info), size: info.size, mtimeMs: info.mtimeMs };
        } catch (error) {
          if (missing(error)) return null;
          throw error;
        }
      }
      case "list": {
        let names;
        try {
          names = await readdir(call.path);
        } catch (error) {
          if (missing(error)) return null;
          throw error;
        }
        const entries = [];
        for (const name of names) {
          try {
            const info = await lstat(join(call.path, name));
            entries.push({ name, kind: kindOf(info), size: info.size, mtimeMs: info.mtimeMs });
          } catch {
            // Gone between the listing and its look.
          }
        }
        return entries;
      }
      default:
        throw new Error(`This connector has no operation ${String(call.op)}: update it`);
    }
  };
}

/** The socket's address for a workspace: the repository's without one. */
export const socketUrl = (base, workspace) => {
  const url = new URL(base);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = workspace
    ? `/api/workspaces/${workspace}/sessions/repo/laptop`
    : "/api/sessions/repo/laptop";
  url.search = "";
  return url.href;
};

/** This machine's own names: `*.localhost` too, which `pnpm dev`'s portless address uses (RFC 6761). */
const loopback = (host) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host === "[::1]" ||
  /^127\.\d+\.\d+\.\d+$/u.test(host);

/** Why a workspace's address cannot carry the device token, if it cannot: plain HTTP leaves this machine only in https. */
export const insecure = (base) => {
  const url = new URL(base);
  return url.protocol === "http:" && !loopback(url.hostname)
    ? `The device token goes over https only: use the workspace's https:// address, or a forward to localhost`
    : undefined;
};

/** Whether the workspace refuses the token itself, which a failed WebSocket handshake does not say. */
const tokenRefused = async (address, token) => {
  const url = new URL(address);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  try {
    // A probe that hangs must not hold up the next dial.
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.status === 401 || response.status === 403
      ? `HTTP ${response.status}: sign this device in again`
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Keeps this machine connected until the workspace refuses it: it dials again after a drop, or when the workspace has
 * not answered its pings for as long as the workspace waits before it counts the machine offline, waiting longer each
 * time up to half a minute. Resolves with the reason it stopped.
 */
export function connect({
  url,
  token,
  workspace,
  name,
  log = console.log,
  pingEveryMs = PING_EVERY_MS,
  quietAfterMs = QUIET_AFTER_MS,
}) {
  const handle = createHandler({ log: (line) => log(`  ${line}`) });
  const refusal = insecure(url);
  if (refusal !== undefined) {
    log(`${refusal}.`);
    return Promise.resolve(refusal);
  }
  const address = socketUrl(url, workspace);
  let delay = 1000;
  return new Promise((stopped) => {
    const dial = () => {
      const socket = new WebSocket(address, { headers: { Authorization: `Bearer ${token}` } });
      let pinger;
      let opened = false;
      let over = false;
      let heard = Date.now();
      const refused = (reason) => {
        over = true;
        clearInterval(pinger);
        log(`The workspace refused this machine: ${reason}.`);
        stopped(reason);
      };
      const again = (why) => {
        if (over) return;
        over = true;
        clearInterval(pinger);
        log(`Disconnected${why ? ` (${why})` : ""}; connecting again in ${delay / 1000} s.`);
        setTimeout(dial, delay);
        delay = Math.min(delay * 2, 30_000);
      };
      socket.addEventListener("open", () => {
        opened = true;
        delay = 1000;
        heard = Date.now();
        socket.send(JSON.stringify(hello(name)));
        pinger = setInterval(() => {
          // A socket that went silent, as across a sleep or a network change, may never say it closed.
          if (Date.now() - heard > quietAfterMs) {
            again("the workspace stopped answering");
            socket.close();
            return;
          }
          socket.send('{"type":"ping"}');
        }, pingEveryMs);
      });
      socket.addEventListener("message", async (event) => {
        heard = Date.now();
        let frame;
        try {
          frame = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (frame.type === "welcome") log(`Connected to ${url} as ${frame.name}.`);
        if (frame.type !== "call") return;
        const { id, type: _type, ...call } = frame;
        try {
          const value = await handle(call);
          socket.send(JSON.stringify({ type: "result", id, ok: true, value }));
        } catch (error) {
          socket.send(
            JSON.stringify({
              type: "result",
              id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
      socket.addEventListener("close", async (event) => {
        if (over) return;
        // The workspace refused this machine: a revoked device, another protocol, another connector of its name.
        // Dialing again would not help.
        if (event.code === 1008) return refused(event.reason || "signed out");
        // A handshake the workspace answered with 401 or 403 fails like a network drop: the token says which it was.
        const why = opened ? undefined : await tokenRefused(address, token);
        if (why !== undefined) return refused(why);
        again(event.reason);
      });
      // A failed dial also closes the socket, which dials again.
      socket.addEventListener("error", () => {});
    };
    dial();
  });
}

const option = (args, flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

/** The CLI, which the Mac app calls too with its settings in the environment. */
export async function main(args = process.argv.slice(2), env = process.env) {
  const url = args.find((each) => /^https?:\/\//u.test(each)) ?? env.PI_SUPERAGENT_URL;
  const token = env.PI_SUPERAGENT_TOKEN;
  if (url === undefined || token === undefined || token === "") {
    console.error(
      "Usage: PI_SUPERAGENT_TOKEN=<device token> node laptop.mjs <https://agent> [--workspace <id>] [--name <name>]",
    );
    process.exit(2);
  }
  const reason = await connect({
    url,
    token,
    workspace: option(args, "--workspace") ?? env.PI_SUPERAGENT_WORKSPACE,
    name: option(args, "--name") ?? env.PI_SUPERAGENT_MACHINE,
  });
  console.error(reason);
  process.exit(1);
}

const direct = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
})();
if (direct) await main();
