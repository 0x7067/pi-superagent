import { DurableObject } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { Workspace } from "@cloudflare/computer";
import { ContainerBackend, withWorkspaceContainer } from "@cloudflare/computer/backends/container";
import { createGitClient } from "@cloudflare/computer/git";
import { LINUX_ROOT, LinuxSandboxCore, type LinuxWorkspace } from "./linux-core.ts";
import type { SandboxExecOptions, SandboxExecResult, SandboxPort, SandboxStat } from "./port.ts";
import { shellQuote } from "./env.ts";
import { fileRuns } from "./runs.ts";
import {
  gitHttpTemporary,
  httpTemporary,
  temporaryFailure,
  TemporaryTransportError,
  type TemporaryFailure,
} from "./transport-failure.ts";

/** RPC exceptions lose custom properties. Older callers still expect any failure to throw. */
async function gitRpc(
  operation: () => Promise<void>,
  reportTemporary: boolean,
): Promise<TemporaryFailure | undefined> {
  try {
    await operation();
  } catch (error) {
    const failure = temporaryFailure(error);
    if (reportTemporary && failure !== undefined) return failure;
    throw error;
  }
}

async function gitCall(operation: () => Promise<TemporaryFailure | undefined>): Promise<void> {
  try {
    const failure = await operation();
    if (failure !== undefined) throw new TemporaryTransportError(failure);
  } catch (error) {
    // The agent and sandbox deploy separately. An older sandbox still sends Git's HTTP diagnostic as an exception.
    if (error instanceof Error && !(error instanceof TemporaryTransportError))
      throw gitHttpTemporary(error.message) ?? error;
    throw error;
  }
}

/** Dependency folders stay on the container's own disk: full-speed installs, redone after the container stops. */
const UNSYNCED = ["**/node_modules", "**/.venv", "**/target", "**/.pnpm-store"];

// The backend is a base-class field so it exists when the subclass's workspace field is initialized.
class LinuxSandboxBase extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  readonly backend = new ContainerBackend({
    container: () => this,
    workspace: { binding: "LINUX_SANDBOX", id: this.ctx.id.toString() },
    // Package installs need the internet. The GitHub token never enters the container: see `gitFetch`.
    egress: { mode: "direct" },
    name: "sandbox",
    // The image carries the toolchains a worker builds with (about 10 GB), and an image may be as large as the disk:
    // 4 vCPU, 12 GiB and 20 GB leave room to install and build.
    instance: "standard-4",
    ignore: UNSYNCED,
  });
}

type GitCredentials = { readonly repo: string; readonly token: string };

/**
 * One Linux sandbox per work item: a `@cloudflare/computer` workspace whose files live in this object's storage and
 * whose commands run in a container this object starts on demand.
 */
export class LinuxSandbox extends LinuxSandboxBase {
  readonly #gitCredentials = new AsyncLocalStorage<GitCredentials | undefined>();
  /** Adds the bot's token to git requests for the served repository, here in the Worker. */
  readonly #gitFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const credentials = this.#gitCredentials.getStore();
    const repo = (credentials?.repo ?? this.env.GITHUB_REPO).toLowerCase();
    const token = credentials?.token ?? this.env.GITHUB_TOKEN;
    const served =
      url.origin === "https://github.com" &&
      repo !== "" &&
      url.pathname.toLowerCase().startsWith(`/${repo}.git/`);
    if (!served || token === undefined) return fetch(request);
    // A redirect is not followed with the token attached.
    const authed = new Request(request, { redirect: "manual" });
    authed.headers.set("Authorization", `Basic ${btoa(`x-access-token:${token}`)}`);
    const response = await fetch(authed);
    const failure = httpTemporary(response, Date.now());
    if (failure !== undefined) {
      await response.body?.cancel();
      throw new TemporaryTransportError(failure);
    }
    return response;
  };

  readonly #workspace = new Workspace({
    storage: this.ctx.storage,
    backends: [this.backend],
    git: createGitClient({ fetch: this.#gitFetch }),
  });

  readonly #core = new LinuxSandboxCore(this.#adapter(), {
    now: () => Date.now(),
    setAlarm: (at) => this.ctx.storage.setAlarm(at),
    containerRunning: () => this.ctx.container?.running === true,
    stopContainer: async (reason) => {
      await this.ctx.container?.destroy(reason);
    },
    deleteStorage: async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    },
  });

  #adapter(): LinuxWorkspace {
    const workspace = (): Workspace => this.#workspace;
    return {
      exec: async (command, options) => {
        const handle = await workspace().runtime.exec(command, { ...options, encoding: "utf8" });
        const result = await handle.result();
        return {
          status: result.status,
          exitCode: result.exitCode ?? null,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      },
      readFile: async (path) =>
        new Uint8Array(await new Response(await workspace().fs.readFile(path)).arrayBuffer()),
      writeFile: (path, content) => workspace().fs.writeFile(path, content),
      mkdir: async (path) => {
        await workspace().fs.mkdir(path, { recursive: true });
      },
      lstat: (path) => workspace().fs.lstat(path),
      clone: async ({ url, dir, ref }) => {
        // History is not needed to branch, commit and push.
        await workspace().git.clone({ url, dir, ref, depth: 1, singleBranch: true });
      },
      push: async ({ dir, ref }) => {
        const result = await workspace().git.push({ dir, remote: "origin", ref });
        return { ok: result.ok, error: result.error };
      },
    };
  }

  /** The container dials back into the workspace through this object's fetch. */
  override fetch(request: Request): Promise<Response> {
    return this.backend.handleFetch(request);
  }

  override alarm(): Promise<void> {
    return this.#core.alarm();
  }

  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult> {
    return this.#core.exec(command, options);
  }
  /**
   * Starts `command` in its own session, so it outlives this call, and returns its process id. Its deadline is
   * `timeout`'s, as the command keeps running when the call that started it ends.
   */
  async startDetached(command: string, options: SandboxExecOptions = {}): Promise<string> {
    const { timeoutMs, ...rest } = options;
    const bounded =
      timeoutMs === undefined ? command : `timeout ${Math.ceil(timeoutMs / 1000)}s ${command}`;
    const started = await this.#core.exec(
      `setsid ${bounded} </dev/null >/dev/null 2>&1 & echo $!`,
      {
        ...rest,
        timeoutMs: DETACH_TIMEOUT_MS,
      },
    );
    const pid = started.stdout.trim();
    if (started.exitCode !== 0 || !/^\d+$/.test(pid)) {
      throw new Error(`Could not start a detached command: ${started.stderr || started.stdout}`);
    }
    return pid;
  }
  /** Checking an unknown PID syncs the workspace so the caller can discover it. Older sandboxes return false. */
  async running(handle: string | null): Promise<boolean> {
    if (handle === null) {
      if (this.ctx.container?.running) {
        for await (const progress of this.#workspace.pull()) {
          if (progress.complete) break;
        }
      }
      return false;
    }
    if (!/^\d+$/.test(handle)) return false;
    const probe = await this.#core.exec(`kill -0 ${handle} 2>/dev/null`, {
      timeoutMs: DETACH_TIMEOUT_MS,
    });
    return probe.exitCode === 0;
  }
  readBytes(path: string): Promise<Uint8Array | null> {
    return this.#core.readBytes(path);
  }
  write(path: string, content: string | Uint8Array): Promise<void> {
    return this.#core.write(path, content);
  }
  stat(path: string): Promise<SandboxStat | null> {
    return this.#core.stat(path);
  }
  clone(options: {
    repo: string;
    branch: string;
    dir: string;
    reportTemporary?: true;
    credentials?: GitCredentials;
  }): Promise<TemporaryFailure | undefined> {
    return this.#gitCredentials.run(options.credentials, () =>
      gitRpc(() => this.#core.clone(options), options.reportTemporary === true),
    );
  }
  push(options: {
    dir: string;
    branch: string;
    reportTemporary?: true;
    credentials?: GitCredentials;
  }): Promise<TemporaryFailure | undefined> {
    return this.#gitCredentials.run(options.credentials, () =>
      gitRpc(() => this.#core.push(options), options.reportTemporary === true),
    );
  }
  destroy(reason: string): Promise<void> {
    return this.#core.destroy(reason);
  }
}

/** How long starting a detached command, or asking whether it runs, may take. */
const DETACH_TIMEOUT_MS = 30_000;

/** Linux sandboxes, one Durable Object per id. */
export function linuxSandboxes(
  namespace: DurableObjectNamespace<LinuxSandbox>,
  credentials?: () => Promise<GitCredentials>,
): (id: string) => SandboxPort {
  return (id) => {
    const stub = namespace.getByName(id);
    const files = {
      root: LINUX_ROOT,
      readBytes: async (path: string) => stub.readBytes(path),
      write: async (path: string, content: string | Uint8Array) => stub.write(path, content),
      stat: async (path: string) => stub.stat(path),
    };
    return {
      id: `linux:${id}`,
      ...files,
      exec: async (command, options) => stub.exec(command, options),
      mkdir: async (path, mode) => {
        const made = await stub.exec(`mkdir -p -m ${mode.toString(8)} ${shellQuote(path)}`);
        if (made.exitCode !== 0)
          throw new Error(made.stderr.trim() || `mkdir exited ${made.exitCode}`);
      },
      destroy: async (reason) => stub.destroy(reason),
      git: {
        clone: (options) =>
          gitCall(async () =>
            stub.clone({
              ...options,
              reportTemporary: true,
              ...(credentials === undefined ? {} : { credentials: await credentials() }),
            }),
          ),
        push: (options) =>
          gitCall(async () =>
            stub.push({
              ...options,
              reportTemporary: true,
              ...(credentials === undefined ? {} : { credentials: await credentials() }),
            }),
          ),
      },
      runs: fileRuns(files, {
        shell: "bash",
        start: async (command, options) => stub.startDetached(command, options),
        running: async (handle) => stub.running(handle),
        refresh: async () => {
          await stub.running(null);
        },
      }),
    };
  };
}
