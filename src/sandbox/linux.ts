import { DurableObject } from "cloudflare:workers";
import { Workspace } from "@cloudflare/computer";
import { ContainerBackend, withWorkspaceContainer } from "@cloudflare/computer/backends/container";
import { createGitClient } from "@cloudflare/computer/git";
import { LINUX_ROOT, LinuxSandboxCore, type LinuxWorkspace } from "./linux-core.ts";
import type { SandboxExecOptions, SandboxExecResult, SandboxPort, SandboxStat } from "./port.ts";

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

/**
 * One Linux sandbox per work item: a `@cloudflare/computer` workspace whose files live in this object's storage and
 * whose commands run in a container this object starts on demand.
 */
export class LinuxSandbox extends LinuxSandboxBase {
  /** Adds the bot's token to git requests for the served repository, here in the Worker. */
  readonly #gitFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const repo = this.env.GITHUB_REPO.toLowerCase();
    const served =
      url.origin === "https://github.com" &&
      repo !== "" &&
      url.pathname.toLowerCase().startsWith(`/${repo}.git/`);
    if (!served || this.env.GITHUB_TOKEN === undefined) return fetch(request);
    // A redirect is not followed with the token attached.
    const authed = new Request(request, { redirect: "manual" });
    authed.headers.set("Authorization", `Basic ${btoa(`x-access-token:${this.env.GITHUB_TOKEN}`)}`);
    return fetch(authed);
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
  readBytes(path: string): Promise<Uint8Array | null> {
    return this.#core.readBytes(path);
  }
  write(path: string, content: string | Uint8Array): Promise<void> {
    return this.#core.write(path, content);
  }
  stat(path: string): Promise<SandboxStat | null> {
    return this.#core.stat(path);
  }
  clone(options: { repo: string; branch: string; dir: string }): Promise<void> {
    return this.#core.clone(options);
  }
  push(options: { dir: string; branch: string }): Promise<void> {
    return this.#core.push(options);
  }
  destroy(reason: string): Promise<void> {
    return this.#core.destroy(reason);
  }
}

/** Linux sandboxes, one Durable Object per id. */
export function linuxSandboxes(
  namespace: DurableObjectNamespace<LinuxSandbox>,
): (id: string) => SandboxPort {
  return (id) => {
    const stub = namespace.getByName(id);
    return {
      id: `linux:${id}`,
      root: LINUX_ROOT,
      exec: async (command, options) => stub.exec(command, options),
      readBytes: async (path) => stub.readBytes(path),
      write: async (path, content) => stub.write(path, content),
      stat: async (path) => stub.stat(path),
      destroy: async (reason) => stub.destroy(reason),
      git: {
        clone: async (options) => stub.clone(options),
        push: async (options) => stub.push(options),
      },
    };
  };
}
