# Sandboxes and hosting for pi-superagent on OpenOrange

Research date: 2026-11-16. OpenOrange release at the time: 1.0.3
([release](https://github.com/rivet-dev/open-orange/releases/tag/v1.0.3)). Source links point at `main` of each
repository on that date (open-orange `00bdf6a`, rivet-dev/agents `21c248b`, rivet-dev/agentos `e57c6aa`, Nimbus
`60f1c95`). Paths without a URL are files in this repository. Anything marked **UNVERIFIED** has no primary source
behind it.

## Bottom line

Hosting is limited to Railway, Render or a Hetzner Cloud VPS. gVisor-level isolation is acceptable.

- **Recommended: one Hetzner Cloud VPS running everything, with gVisor sandboxes.**
  - **One box:** the Rivet control plane (one instance), the OpenOrange `orange serve` node, and
    **OpenSandbox in Docker mode with gVisor (`runsc`)** for the linux sandboxes.
  - **Why gVisor:** a Hetzner Cloud VPS has no KVM. Hetzner's FAQ answers "is nested virtualization possible?" with
    "No, this is not possible on cloud server" ([Hetzner Cloud FAQ](https://docs.hetzner.com/cloud/servers/faq/)). gVisor's
    default `systrap` platform is "a better choice when running inside a VM, or on a machine without virtualization
    support" ([gVisor platforms](https://gvisor.dev/docs/architecture_guide/platforms/)).
  - **Why OpenSandbox:** it already gives an HTTP API with a TypeScript SDK (commands, files, lifecycle), Docker named
    volumes and gVisor, so we do not build that service.
  - **Persistence:** each sandbox keeps a named volume. A container stopped when idle is replaced by a new one on the
    same volume, which matches `linux-core.ts`'s 10-minute idle stop.
  - **Cost:** a **CX43 (8 vCPU, 16 GB, 160 GB) is €16.49 a month**
    ([Hetzner cost-optimized](https://www.hetzner.com/cloud/cost-optimized)). Optional Object Storage for durable Rivet
    data adds €6.49 a month ([Hetzner Object Storage](https://www.hetzner.com/storage/object-storage)). About €23 a month
    in all, excluding VAT, with no per-sandbox charge. Hetzner notes that the cost-optimized line has limited stock, and
    its page showed "currently unavailable" on 2026-11-16 (possibly only for the default location). If no CX43 can be
    created, the next step up with the same RAM is a CPX42 at €59.49.
- **nimbus kind on that VPS:** the Nimbus Worker cannot run on OpenOrange, because it needs Worker Loader
  `getDurableObjectClass()`. Two ways to cover the kind:
  - Serve it from the same gVisor backend with a slim image and small limits. This is the simplest: one backend.
  - Keep `pi-superagent-nimbus` on Cloudflare and call it over HTTPS (Workers Paid, $5 a month). This needs no code
    beyond dropping the service binding.

  **agentOS** (Rivet's Wasm VMs) is the Rivet-native alternative.

- **Railway or Render:** neither documents `/dev/kvm` or privileged containers. Railway's own forum says nested
  containers are not supported (UNVERIFIED in docs). Self-hosted sandboxes are therefore out on both. Each now sells
  its own managed sandbox VMs, which are the natural backend there:
  - **Render Sandboxes** (beta): Firecracker, custom images, idle suspend and auto-resume.
  - **Railway Sandboxes:** VMs, disk checkpoints, no suspend.
  - **Hosted E2B or Vercel:** the alternatives on either platform.
  - **Estimated totals:** about **$45–55 a month** on either, with the Rivet control plane on Rivet Cloud Hobby
    ($18).
- **Rivet Cloud alone** (Hobby + one R-20 node) is $70 a month before any sandbox provider
  ([Rivet pricing](https://rivet.dev/pricing)).
- **What blocks a move today:**
  1. OpenOrange runs no custom container images.
  2. There are no service bindings to Workers outside the `orange` process.
  3. Worker Loader `getDurableObjectClass()` is unsupported.
  4. Our `wrangler.jsonc` uses `exports`, which stops `orange dev`.
  5. `@cloudflare/computer`'s storage of the workspace in a Durable Object has no equivalent on OpenOrange.

  None of these blocks is in pi-superagent's agent logic. The `SandboxPort` seam (`src/sandbox/port.ts`) isolates all
  of them.

## What pi-superagent needs (from the code)

- `src/sandbox/port.ts`: `SandboxPort` is `exec(command, {cwd, env, timeoutMs})`, `readBytes`, `write`, `stat`,
  `destroy`, plus an optional `git` with `clone` and `push`. With no `git`, the harness clones and pushes through
  commands that get the credentials in their environment. `SandboxProvider = (id, kind) => SandboxPort`, and
  `src/session.ts:239-250` picks `linux` or `nimbus` per call. Any backend reachable over HTTP from Node can implement
  this interface. The current providers also implement `runs.start(key, command, options)` and `runs.result(key)`:
  replacements must preserve keyed commands and recover results after session restarts rather than silently falling
  back to attached execution. Include that persistence and recovery work in provider estimates.
- **nimbus** (`src/sandbox/nimbus.ts`, `src/sandboxes.ts`, `wrangler.sandboxes.jsonc`): the current provider takes a
  `Nimbus` instance created with `Nimbus.fromEnv`, backed by the separate sandbox Worker's Durable Objects, Worker
  Loader and R2 bindings. The earlier standalone `nimbus/` project and endpoint-based factory were removed. The
  current sandbox Worker's HTTP entrypoint returns 404; its existing RPC bindings are not a remote HTTPS API.
- **linux** (`src/sandbox/linux.ts`, `src/sandbox/linux-core.ts`, `sandbox/Dockerfile`):
  - **Runtime and files:** `@cloudflare/computer` `ContainerBackend` on a `standard-2` instance. Workspace files live
    in the Durable Object's storage, and the container mounts them over FUSE.
  - **Idle stop:** the container is destroyed after `IDLE_STOP_MS` (10 min) idle, and the next command starts a fresh
    one on the same files.
  - **Git:** clone and push run in the Worker through isomorphic-git, with the token added in `#gitFetch`, so the
    GitHub token never enters the container.
  - **Image:** a multi-stage Dockerfile (`computerd` stage, `mise` stage, Debian trixie) with node, python, go, uv,
    pnpm, bun, gh, chromium and ffmpeg.

## Recommended route: gVisor on a Hetzner Cloud VPS

### Does runsc run on a Hetzner Cloud VPS?

Yes. A Hetzner Cloud server is a KVM guest with no nested virtualization
([Hetzner Cloud FAQ](https://docs.hetzner.com/cloud/servers/faq/),
[technical FAQ](https://docs.hetzner.com/cloud/technical-details/faq/): "We are running KVM as a hypervisor"). gVisor's
`systrap` platform intercepts syscalls with seccomp's `SECCOMP_RET_TRAP` and needs no KVM. It "replaced `ptrace` as the
default gVisor platform in mid-2023", and it is the recommended platform "inside a VM, or on a machine without
virtualization support" ([gVisor platforms](https://gvisor.dev/docs/architecture_guide/platforms/)). gVisor "works
well when running within a KVM-based virtual machine" ([gVisor compatibility](https://gvisor.dev/docs/user_guide/compatibility/)).
Setup is `sudo runsc install` and then `docker run --runtime=runsc`
([gVisor Docker quick start](https://gvisor.dev/docs/user_guide/quick_start/docker/)). We have not run it on a Hetzner
VPS (UNVERIFIED in practice).

### Does `sandbox/Dockerfile` run under runsc?

Mostly as is, with these changes and caveats:

- **Drop `computerd`, FUSE and `ENTRYPOINT`.** They exist only for `@cloudflare/computer`'s FUSE workspace mount. The
  workspace becomes a Docker named volume, so FUSE is no longer needed. gVisor's FUSE support was not checked, because
  this design does not use it.
- **Language runtimes:** gVisor "releases go through the regression tests of popular language runtimes (Python, Java,
  Node.js, PHP, Go)" ([compatibility](https://gvisor.dev/docs/user_guide/compatibility/)). The mise toolchains (node,
  python, go, uv, pnpm, bun) should work. Rust builds are not covered by that statement (UNVERIFIED).
- **Known gaps that could matter:**
  - **Resource limits:** "resource limits are not enforced within the sandbox", so limits must be set on the host
    cgroup (`docker run --cpus/--memory`).
  - **io_uring:** "disabled by default". Runtimes fall back to epoll.
  - **Other gaps:** no block-device mounts, iptables only partly supported, and no KVM inside the sandbox.

  All from [compatibility](https://gvisor.dev/docs/user_guide/compatibility/).

- **Chromium:** Chromium's own sandbox inside gVisor is UNVERIFIED. Plan for `--no-sandbox` in headless screenshot
  runs; gVisor is then the boundary. ffmpeg is plain user-space code and should be unaffected (UNVERIFIED).
- **Filesystem:** the root filesystem gets a file-backed overlay by default (`--overlay2=root:self`)
  ([gVisor filesystem](https://gvisor.dev/docs/user_guide/filesystem/)). OpenSandbox's Docker snapshots need
  `--overlay2=none` ([OpenSandbox secure container](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/secure-container.md)).
  We do not need those snapshots if state lives on volumes.

### Which ready-made project gives the HTTP API

| Project                                                     | gVisor (runsc)                                                                                                                                                                                             | Runs on a KVM-less VPS          | HTTP API for exec + files + lifecycle                                                                                  | Node client                                                                                           | Verdict                                                                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OpenSandbox** (Docker mode)                               | **Yes**: `secure_runtime = "gvisor"`; "Docker mode is fully supported for secure container runtimes" ([guide](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/secure-container.md)) | Yes                             | Yes: `sandbox.commands.run`, `sandbox.files.*`, lifecycle ([README](https://github.com/opensandbox-group/OpenSandbox)) | `npm install @alibaba-group/opensandbox` ([README](https://github.com/opensandbox-group/OpenSandbox)) | **Use this**                                                                                                                                                          |
| kubernetes-sigs/agent-sandbox                               | Yes, via RuntimeClass                                                                                                                                                                                      | Yes, but needs Kubernetes (k3s) | CRDs; TS client unverified ([repo](https://github.com/kubernetes-sigs/agent-sandbox))                                  | UNVERIFIED                                                                                            | Overkill for one VPS                                                                                                                                                  |
| Daytona OSS                                                 | Runtime configurable                                                                                                                                                                                       | Yes                             | Yes                                                                                                                    | TS SDK                                                                                                | **Archived**; compose "not safe to use in production" ([repo](https://github.com/daytonaio/daytona))                                                                  |
| E2B Embed, microsandbox, firecrab, nehemiah, zeroboot, Kata | No (Firecracker, libkrun or a VM)                                                                                                                                                                          | **No: need `/dev/kvm`**         | —                                                                                                                      | —                                                                                                     | Out on Hetzner Cloud                                                                                                                                                  |
| `@rivet-dev/sandbox-adapter/docker`                         | No runtime option; runs the `docker` CLI                                                                                                                                                                   | Yes                             | Library, not a service                                                                                                 | Yes                                                                                                   | Would need a `--runtime` option and the Docker socket on the node ([docker.ts](https://github.com/rivet-dev/agents/blob/main/packages/sandbox-adapter/src/docker.ts)) |

**OpenSandbox details that matter:**

- **Server and runtime:** the server is configured once with the secure runtime, and it "will refuse to start if the
  runtime is unavailable" ([guide](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/secure-container.md)).
- **Workspace volumes:** in Docker mode the `pvc` volume backend "maps to a Docker named volume", read-write, with
  `mountPath` on a non-root path
  ([Docker PVC volume example](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/examples/docker-pvc-volume-mount.md)).
  That is the per-sandbox workspace volume.
- **Authentication:** the lifecycle server has API-key middleware
  ([auth.py](https://github.com/opensandbox-group/OpenSandbox/blob/main/server/opensandbox_server/middleware/auth.py)).
  Its "Secure Access" for sandbox endpoints is Kubernetes-only (Docker "rejects `secureAccess: true` with `400`")
  ([secure access](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/secure-access.md)). So keep
  the server and its sandboxes on the VPS's loopback or private interface, and the OpenOrange node on the same box.
- **Pause:** auto-pause and wake are for its Kubernetes "Fast Sandbox" backend only
  ([auto-pause](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/auto-pause-wake.md)), and
  pause/resume is documented for Kubernetes
  ([pause-resume](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/pause-resume.md)). On Docker
  we use stop-and-recreate on a volume, described below.
- **Repo:** Apache-2.0, 17.4k stars, release-1.2.1 on 2026-11-13 (`gh repo view`).

**If OpenSandbox does not work out, the smallest custom service** is about six authenticated endpoints over the Docker
Engine API:

- create: `POST /containers/create` with `HostConfig.Runtime: "runsc"`, a named volume at `/workspace`, `--cpus` and
  `--memory`
- exec: `POST /containers/{id}/exec` + `/exec/{id}/start`, with a timeout
- read and write: `GET/PUT /containers/{id}/archive`, which carries tar
- stat: through `exec`
- stop
- destroy: remove the container and the volume

It should run as its own process so the OpenOrange node never holds the Docker socket, which is root-equivalent.

### Persistence: volume per sandbox, stop when idle

- **Volume:** each sandbox id gets a named volume `pi-ws-<id>` mounted at `/workspace`.
- **Idle stop:** after `IDLE_STOP_MS` (10 min) idle, the container is stopped and removed. The next `exec` creates a
  new container on the same volume. This is what `LinuxSandboxCore` already does: it calls `stopContainer` on its
  alarm and starts a fresh container on the next command (`src/sandbox/linux-core.ts`). Its `LinuxWorkspace` and
  `LinuxHost` interfaces can be implemented against OpenSandbox. The `LinuxSandbox` Durable Object can stay, minus its
  `containers` entry, because OpenOrange supports Durable Object alarms
  ([durable objects](https://openorange.dev/docs/bindings/durable-objects/)).
- **Lost on restart:** tool caches outside `/workspace`, such as per-project mise installs under `/root`, are lost on
  each new container, as `node_modules` already is today (`UNSYNCED` in `linux.ts`). A second cache volume per
  sandbox avoids that.
- **destroy:** removes the container and the volume.
- **Git:** clone and push move into the sandbox, with `GH_TOKEN` in the command environment. The image already sets
  `gh auth git-credential` as git's helper. Today's "token never enters the container" property is lost.

### Sizing and price on Hetzner Cloud

Prices are from Hetzner's pages on 2026-11-16, excluding VAT.

| Type     | vCPU                  | RAM   | Disk   | €/month   | Source                                                                   |
| -------- | --------------------- | ----- | ------ | --------- | ------------------------------------------------------------------------ |
| CX33     | 4 (shared, Intel/AMD) | 8 GB  | 80 GB  | 8.99      | [cost-optimized](https://www.hetzner.com/cloud/cost-optimized)           |
| **CX43** | 8 (shared)            | 16 GB | 160 GB | **16.49** | [cost-optimized](https://www.hetzner.com/cloud/cost-optimized)           |
| CX53     | 16 (shared)           | 32 GB | 320 GB | 29.99     | [cost-optimized](https://www.hetzner.com/cloud/cost-optimized)           |
| CPX42    | 8 (AMD)               | 16 GB | 320 GB | 59.49     | [regular performance](https://www.hetzner.com/cloud/regular-performance) |
| CCX23    | 4 (dedicated AMD)     | 16 GB | 160 GB | 73.49     | [general purpose](https://www.hetzner.com/cloud/general-purpose)         |

- **Fit:** one CX43 hosts everything.
  - The Rivet engine and the `orange serve` node take about 2–3 GB (UNVERIFIED; measure).
  - Each active linux sandbox gets up to 2 vCPU and 4 GB through cgroup limits, so 2–3 sandboxes run at once.
  - Disk: the sandbox image (chromium, go, two node and python versions; size UNVERIFIED) plus one volume per
    sandbox fits in 160 GB to start.
- **When to move up:** to CX53 for more concurrent sandboxes, or to CCX23 if shared-vCPU contention hurts. Cost-optimized
  (CX) types are EU-only, and their availability varies by location (the page shows some types as "currently
  unavailable").
- **Rivet on one box:** the single-instance control plane keeps "one copy of your data"
  ([Docker Compose guide](https://rivet.dev/docs/deploy/self-host/control-plane/docker-compose/)). Point its
  `object_storage.primary` at Hetzner Object Storage, an S3-compatible backend
  ([storage](https://rivet.dev/docs/deploy/self-host/control-plane/storage/)), at €6.49 a month including 1 TB
  ([object storage](https://www.hetzner.com/storage/object-storage)). Recent writes then sit on the local disk and the
  durable copy is in the bucket. Leave bucket versioning off
  ([Hetzner guide](https://rivet.dev/docs/deploy/self-host/control-plane/hetzner/)).
- **HA:** the three-server Hetzner HA layout (3 servers, a private network and a Load Balancer at €7.49 a month,
  [load balancer](https://www.hetzner.com/cloud/load-balancer)) is the production upgrade. It is not needed for one
  user.
- **Alternative:** Hetzner **dedicated** (Robot) servers are bare metal, so KVM works there
  ([managed vs bare metal](https://docs.hetzner.com/managed/managed-server/managed-vs-bare-metal-server/): "suitable for
  … virtualization"). With one, Firecracker options such as E2B Embed come back.

## Question 1: sandbox options

### Two routes, and why the direct route wins

| Route                                                                                      | What it takes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Verdict                                                                                                       |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **A. OpenOrange Sandbox binding** (`@cloudflare/sandbox` API on `ORANGE_SANDBOX_PROVIDER`) | Rewrite `linux.ts` from `@cloudflare/computer` to `@cloudflare/sandbox`. `ctx.container.start()` only accepts `cloudflare/sandbox` images, and no image is built ([docs](https://openorange.dev/docs/bindings/sandbox/)). The wired providers are `local`, `agentos`, `e2b`, `daytona` and `freestyle`, each created with **empty options**: E2B gets its default `base` template, Daytona its default snapshot ([providers.ts](https://github.com/rivet-dev/open-orange/blob/main/packages/runtime-node/src/modules/cloudflare-sandbox/providers.ts), `adapterFactories`). So there is no custom image without an upstream change. | Not viable today. A custom image needs an upstream PR.                                                        |
| **B. New `SandboxPort` provider in pi-superagent**                                         | Write one provider of about 100–150 lines (E2B, Vercel, Daytona, a self-hosted API, and so on) and call it from `session.ts`. The OpenOrange runtime sees it as ordinary outbound `fetch`.                                                                                                                                                                                                                                                                                                                                                                                                                                          | **Recommended.** Independent of OpenOrange's Containers support, which is "not run" in its conformance suite. |

**Can OpenOrange take another provider?** The provider list is a closed union. `sandboxProviderNames = ["local",
"e2b", "daytona", "freestyle", "agentos"]` and an unknown name throws ([providers.ts](https://github.com/rivet-dev/open-orange/blob/main/packages/runtime-node/src/modules/cloudflare-sandbox/providers.ts)).
`@rivet-dev/sandbox-adapter` 0.5.6 ships one more provider OpenOrange does not wire, **`docker`**, which takes any
image through the `docker` CLI. Its own doc comment says "Meant for local development"
([docker.ts](https://github.com/rivet-dev/agents/blob/main/packages/sandbox-adapter/src/docker.ts),
[package exports](https://github.com/rivet-dev/agents/blob/main/packages/sandbox-adapter/package.json): `agentos`,
`e2b`, `daytona`, `docker`, `freestyle`). It has **no Modal, Vercel, Cloudflare or Fly** provider. Adding a provider
or a template option to OpenOrange is a small upstream change. Even with it, pi-superagent would still have to move off
`@cloudflare/computer`.

`sandbox-agent` (same repo, npm `sandbox-agent` 0.5.6) is a "Universal API for automatic coding agents in sandboxes.
Supports Claude Code, Codex, OpenCode, and Amp" (npm description). It runs third-party agents inside a sandbox and does
not provide a sandbox, so it does not fit here.

### Comparison: hosted providers

Prices are the vendor's rates for **2 vCPU / 4 GiB running 1 hour**, as computed from the pricing pages cited in each
section.

| Option                                  | Fits linux?                       | Fits nimbus?                  | Custom image                                                                                   | Persistence across idle                                                                                  | Isolation                                               | Self-host               | ≈ $/h (2 vCPU, 4 GiB)                                                 | Maturity                 | Source                                                                              |
| --------------------------------------- | --------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------- |
| **E2B**                                 | **Yes**                           | Yes, as a heavier replacement | Template from a registry image (`fromImage`); `fromDockerfile` has no multi-stage              | Pause keeps disk and memory, **kept indefinitely**; auto-pause and auto-resume                           | Firecracker microVM                                     | Yes (E2B Embed)         | 0.17 + Pro $150/mo                                                    | GA, large customer list  | [pricing](https://e2b.dev/pricing)                                                  |
| **Vercel Sandbox**                      | **Yes**                           | Yes                           | Dockerfile → OCI (`vercel vcr build`)                                                          | Persistent by default: stop snapshots the filesystem, any SDK call resumes (no memory)                   | Firecracker microVM                                     | No                      | ≈0.34 at full CPU, ≈0.11 at 10% CPU (CPU billed only while active)    | GA                       | [persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes)        |
| **Daytona (hosted)**                    | Yes, with caveats                 | Yes                           | Dockerfile → snapshot (container class only)                                                   | Stop keeps disk; archive after 7 days; Linux VM class pauses with memory                                 | Container by default; VM class optional                 | OSS archived            | 0.17                                                                  | GA (OSS archived)        | [sandboxes](https://www.daytona.io/docs/en/sandboxes.md)                            |
| **Freestyle**                           | Partly                            | Yes                           | No Dockerfile: Ubuntu base snapshot + setup script                                             | Pause keeps disk and memory; idle auto-pause                                                             | Hardware VM (hypervisor UNVERIFIED)                     | UNVERIFIED              | 0.13 + plan                                                           | GA                       | [pricing and limits](https://www.freestyle.sh/docs/vms/pricing-and-limits.md)       |
| **Modal Sandboxes**                     | Weak                              | Weak                          | `Image.from_dockerfile` (Python SDK); JS uses prebuilt images                                  | No pause: 24 h max, filesystem snapshot → new sandbox                                                    | gVisor or KVM VM                                        | No                      | 0.24                                                                  | GA                       | [sandboxes](https://modal.com/docs/guide/sandboxes)                                 |
| **Render Sandboxes** (beta)             | **Yes**                           | Yes                           | Imported registry images ([sandbox-images](https://github.com/render-examples/sandbox-images)) | Idle suspend, auto-resume; resumable for 30 days; snapshots                                              | Firecracker microVM                                     | No                      | ≈0.15 at 30% CPU (2c-4g: $0.12 per active CPU-hour + $0.076/h memory) | Public beta, Oregon only | [docs](https://render.com/docs/sandboxes)                                           |
| **Railway Sandboxes**                   | Yes, with work                    | Yes                           | Template = Ubuntu base + `apt`/`run` steps; no image import documented                         | No suspend: disk checkpoints, boot from checkpoint                                                       | "fully isolated virtual machine" (hypervisor not named) | No                      | ≈0.15–0.35 (VM rates, CPU used + memory in use)                       | GA                       | [docs](https://docs.railway.com/sandboxes)                                          |
| **Fly Machines + volume**               | Yes (DIY)                         | No                            | Any OCI image or Dockerfile                                                                    | Root filesystem wiped on start, so the workspace goes on a volume; suspend is not recommended above 2 GB | Firecracker                                             | No                      | 0.09 (performance-2x) / 0.035 (shared-cpu-2x)                         | GA                       | [pricing](https://docs.fly.io/about/pricing)                                        |
| **Fly Sprites**                         | Weak (no custom image documented) | Yes                           | Ubuntu with preinstalled toolchains; install the rest                                          | Pauses after about 30 s idle; disk persists                                                              | "hardware-isolated microVM"                             | No                      | ≈0.16 (usage-metered)                                                 | New                      | [lifecycle](https://docs.fly.io/sprites/concepts/lifecycle)                         |
| **Cloudflare (keep current) over HTTP** | **Yes, unchanged**                | **Yes, unchanged**            | Our Dockerfile (Wrangler)                                                                      | Our `@cloudflare/computer` workspace in the Durable Object, as today                                     | Firecracker microVM                                     | No                      | ≈0.18 + Workers Paid $5/mo                                            | Containers beta          | [architecture](https://developers.cloudflare.com/containers/concepts/architecture/) |
| **agentOS hosted (Rivet)**              | No                                | **Yes**                       | No: registry packages only                                                                     | Durable root filesystem; sleeps when idle                                                                | V8 isolates + Wasm (beta security)                      | Yes (same Rivet engine) | Runs on our Actor Nodes                                               | Beta                     | [README](https://github.com/rivet-dev/agentos)                                      |

### Comparison: self-hostable projects

Stars, license, release and push dates come from `gh repo view` and `gh api` on 2026-11-16. zeroboot and nehemiah
details are cited from the sources named in their sections.

| Project                                                                                                     | Fits linux?                                    | Fits nimbus?   | Custom image                                                                       | Persistence                                                               | Isolation                        | Host needs                                               | License    | Stars | Latest release / last push              | Maturity                                        |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------- | ---------- | ----- | --------------------------------------- | ----------------------------------------------- |
| [e2b-dev/runtime](https://github.com/e2b-dev/runtime) (E2B Embed; was e2b-dev/infra)                        | **Yes**                                        | Yes            | Templates from Docker images                                                       | Pause/resume with memory and disk, volumes                                | Firecracker                      | KVM, `/dev/net/tun`, 12 GiB RAM recommended, 20 GiB disk | Apache-2.0 | 1.9k  | 2026.30 (2026-09-10) / 2026-11-16       | Embed not labelled; multi-node "in development" |
| [opensandbox-group/OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) (was alibaba/OpenSandbox) | Yes                                            | Yes            | OCI                                                                                | Docker: commit-based snapshot and fork; Kubernetes: pause to an OCI image | runc, gVisor or Kata             | Docker or Kubernetes                                     | Apache-2.0 | 17.4k | release-1.2.1 (2026-11-13) / 2026-11-17 | Active                                          |
| [superradcompany/microsandbox](https://github.com/superradcompany/microsandbox)                             | Yes, if the agent runs on the same host        | Yes            | Any OCI image                                                                      | Stop/start, snapshot, fork, volumes                                       | libkrun microVM                  | KVM                                                      | Apache-2.0 | 9.1k  | v0.7.15 (2026-11-12) / 2026-11-17       | **Beta** (README)                               |
| [kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox)                           | Yes (needs k8s)                                | Yes            | Any pod image                                                                      | Suspend keeps PVCs                                                        | gVisor or Kata via RuntimeClass  | Kubernetes 1.29+                                         | Apache-2.0 | 4.6k  | v1.0.11 (2026-11-12) / 2026-11-17       | API v1beta1                                     |
| [gvisor/gvisor](https://github.com/gvisor/gvisor) + plain Docker                                            | Yes (DIY API)                                  | Yes            | Any Docker image                                                                   | Docker volume per workspace                                               | User-space kernel (`runsc`)      | Docker                                                   | Apache-2.0 | 20k   | release-20261109.0 / 2026-11-17         | Mature                                          |
| [kata-containers](https://github.com/kata-containers/kata-containers) + Docker                              | Yes (DIY API)                                  | Yes            | Any Docker image                                                                   | Docker volumes                                                            | VM per container                 | KVM                                                      | Apache-2.0 | 9.2k  | 4.3.1 (2026-10-21) / 2026-11-16         | Mature; Docker path tested only with QEMU       |
| [firecracker-microvm/firecracker](https://github.com/firecracker-microvm/firecracker)                       | Building block                                 | Building block | Kernel + rootfs (our own OCI conversion)                                           | Snapshots (diff snapshots in developer preview)                           | KVM microVM                      | KVM                                                      | Apache-2.0 | 38k   | v1.18.0 (2026-11-09) / 2026-11-16       | Mature                                          |
| [SteelCrab/firecrab](https://github.com/SteelCrab/firecrab)                                                 | Yes (SSH-based provider)                       | Yes            | Imports OCI images                                                                 | Persistent disk per VM; stop/start, pause/resume with RAM                 | Firecracker                      | KVM; one `install.sh`; systemd services                  | Apache-2.0 | 60    | v0.4.4 (2026-11-07)                     | Very young, one main maintainer                 |
| [boringcomputers/nehemiah](https://github.com/boringcomputers/nehemiah)                                     | Feature-wise yes; image and self-host are hard | Yes            | Signed `python` / `desktop` ext4 images; custom image means our own signed release | S3-backed volumes outlive machines; keep-alive behind a flag              | Firecracker, jailed              | Latitude.sh bare metal via managed runbook               | Apache-2.0 | 347   | — / 2026-09-19                          | Young                                           |
| [zerobootdev/zeroboot](https://github.com/zerobootdev/zeroboot)                                             | **No**                                         | **No**         | Template re-snapshot                                                               | None (fresh fork per call)                                                | Firecracker/KVM                  | KVM                                                      | Apache-2.0 | 2.5k  | — / 2026-10-18                          | "Working prototype... not production-hardened"  |
| [daytonaio/daytona](https://github.com/daytonaio/daytona)                                                   | No (dead)                                      | No             | OCI                                                                                | Snapshots, volumes                                                        | Privileged Docker                | Docker Compose                                           | AGPL-3.0   | 71k   | v0.190.0 (2026-06-23) / 2026-07-24      | **Archived**                                    |
| [abshkbh/arrakis](https://github.com/abshkbh/arrakis)                                                       | No (stale)                                     | No             | Dockerfile rootfs                                                                  | Snapshot/restore                                                          | cloud-hypervisor                 | KVM                                                      | AGPL-3.0   | 0.9k  | release-36 (2025-06-02) / 2025-06-02    | Stale                                           |
| [firecracker-containerd](https://github.com/firecracker-microvm/firecracker-containerd)                     | No (dead)                                      | No             | OCI                                                                                | —                                                                         | Firecracker                      | KVM                                                      | Apache-2.0 | 3.0k  | none / 2026-11-10                       | **Archived**                                    |
| [coder/coder](https://github.com/coder/coder)                                                               | Heavy                                          | No             | Docker template                                                                    | Workspaces auto-stop; Docker home volume (UNVERIFIED)                     | Whatever the template provisions | Docker or k8s                                            | AGPL-3.0   | 17.4k | v2.38.8 (2026-11-16)                    | Mature, but built for developer workspaces      |

### The serious options

#### E2B (hosted) and E2B Embed (self-hosted on a KVM host)

- **Image:** `Template().fromDockerfile()` reads a Dockerfile but does not support multi-stage builds, and `fromImage()`
  takes any registry image ([base image](https://docs.e2b.dev/template/base-image.md)). Our Dockerfile is multi-stage,
  so we build it ourselves, push it, and use `fromImage`. The `computerd` stage and `ENTRYPOINT` are dropped. Builds may
  take up to 1 h, and disk is 10 GiB on Hobby and 20 GiB or more on Pro
  ([quickstart](https://docs.e2b.dev/template/quickstart), [pricing](https://e2b.dev/pricing)). Our image with
  chromium, go and two node and python versions must fit in that disk. Its size is UNVERIFIED.
- **Persistence:** pause saves the filesystem and memory and is kept "indefinitely". `onTimeout: 'pause'` auto-pauses
  and traffic auto-resumes. Resume takes about 1 s and pausing about 4 s per GiB of RAM. A continuous run is capped at
  1 h on Hobby and 24 h on Pro, and pausing resets the cap
  ([persistence](https://docs.e2b.dev/sandbox/persistence), [pricing](https://e2b.dev/pricing)). This replaces
  `LinuxSandboxCore`'s alarm-based 10-minute idle stop, and resume is faster than today's cold container plus FUSE sync.
  The time to create a new sandbox is UNVERIFIED.
- **Network:** outbound internet is on by default, with allow and deny lists
  ([internet access](https://docs.e2b.dev/network/internet-access.md)).
- **Isolation:** one Firecracker microVM per sandbox, with an nftables egress firewall
  ([runtime](https://github.com/e2b-dev/runtime)).
- **Price:**
  - Rates: $0.000014 per vCPU-second and $0.0000045 per GiB-second, so 2 vCPU and 4 GiB is $0.000046/s, about
    $0.166 an hour.
  - Plans: Hobby is free with a $100 one-time credit, 1 h sessions and 10 concurrent sandboxes. Pro is $150 a month,
    with 24 h sessions and 100 concurrent ([pricing](https://e2b.dev/pricing)).
  - Paused sandboxes cost no compute. A storage charge for them is not listed (UNVERIFIED).
- **Self-host (E2B Embed):** "runs the whole E2B stack, every feature included, on a single machine … Same SDK, same
  API as E2B Cloud. Open source, Apache-2.0", started with `docker compose up -d --wait`
  ([Embed README](https://github.com/e2b-dev/runtime/blob/main/embed/README.md)).
  - **Host requirements:** Linux with KVM and a 4 KiB-page kernel, `/dev/kvm` and `/dev/net/tun`, 12 GiB RAM
    recommended and 20 GiB free disk. `HUGEPAGES` reserves the guest memory
    ([compose README](https://github.com/e2b-dev/runtime/blob/main/embed/compose/README.md)).
  - **`denguinho-server` today:** Ubuntu 26.04.1, `/dev/kvm` present, 20 cores, 61 GiB RAM of which about 9 GiB is
    available, and 93 GB free disk (checked with `free`, `df` and `ls /dev/kvm` on 2026-11-16). RAM must be freed first.
- **Trade-off:** today's design keeps the GitHub token out of the container. With E2B either the token enters the
  sandbox for `git push`, or we keep `SandboxGit` on the host. The second option needs the files on the host, so it
  does not fit. The token is already present for worker commands through `GH_TOKEN` (see the Dockerfile's
  credential helper), so the change is small in practice.

#### Vercel Sandbox: strongest hosted alternative

- **Image:** our Dockerfile is built to an OCI image with `vercel vcr build docker . repo:tag --push`. It must be
  linux/amd64, and ENTRYPOINT and CMD do not run ([images](https://vercel.com/docs/sandbox/concepts/images)).
- **Persistence:** "Persistence is the default." Stop snapshots the filesystem, and "any SDK methods … automatically
  starts a new session". Snapshots expire 30 days after last use by default, or never with `0`. A sandbox that cannot
  resume is removed after 14 days of inactivity
  ([persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes)). Memory is not kept.
- **Isolation and network:** Firecracker microVM with its own kernel. Outbound is open by default, and a firewall
  policy can restrict it ([security](https://vercel.com/docs/sandbox/concepts/security)).
- **Price:** $0.128 per vCPU-hour, billed only while the CPU is active, plus $0.0212 per GB-hour of memory and $0.08
  per GB-month of snapshots. Sessions last up to 24 h on Pro and 45 min on Hobby
  ([pricing](https://vercel.com/docs/sandbox/pricing)). It is cheaper than E2B for an agent that mostly waits, and
  costlier at full CPU.
- **Access:** tokens work from outside Vercel ([sandbox](https://vercel.com/docs/sandbox)).

#### Daytona (hosted)

- **Image:** the CLI `--dockerfile` option or the declarative builder makes a snapshot from a Dockerfile, for the
  container class only ([snapshots](https://www.daytona.io/docs/en/snapshots.md)).
- **Persistence and limits:** the default limits are 4 vCPU, 8 GB and **10 GB disk**. Auto-stop runs after 15 min and
  keeps the disk, and a stopped sandbox is archived after 7 days
  ([sandboxes](https://www.daytona.io/docs/en/sandboxes.md)).
- **Isolation:** the default class is a container sharing the host kernel. A VM class exists
  ([isolation](https://www.daytona.io/docs/en/isolation.md)).
- **Network:** Tiers 1–2 have restricted egress that cannot be changed, while GitHub and npm stay reachable
  ([network limits](https://www.daytona.io/docs/en/network-limits.md)).
- **Price:** $0.0504 per vCPU-hour and $0.0162 per GiB-hour ([pricing](https://www.daytona.io/pricing)).
- **Open source:** the repo was archived, and development moved to a private codebase in June 2026
  ([repo](https://github.com/daytonaio/daytona)).
- **Fit:** it works through OpenOrange's binding, but the weaker default isolation, the small disk and the
  closed-source future put it behind E2B.

#### Freestyle and Modal

- **Freestyle:**
  - **Image and network:** there is no Dockerfile build. You start from an Ubuntu 24.04 base snapshot, run a setup
    script and save a snapshot ([base snapshots](https://www.freestyle.sh/docs/vms/base-snapshots.md)). VMs have
    **no egress by default** ([VMs](https://www.freestyle.sh/docs/vms.md)). OpenOrange adds an allow-all firewall rule
    for this reason ([providers.ts](https://github.com/rivet-dev/open-orange/blob/main/packages/runtime-node/src/modules/cloudflare-sandbox/providers.ts)).
  - **Persistence:** pause keeps memory and disk ([lifecycle](https://www.freestyle.sh/docs/vms/lifecycle.md)).
  - **Price:** $0.04032 per vCPU-hour and $0.0129 per GiB-hour
    ([pricing and limits](https://www.freestyle.sh/docs/vms/pricing-and-limits.md)).
- **Modal:** it has no pause. A sandbox lives at most 24 h, and persistence means filesystem snapshots that become new
  images ([sandboxes](https://modal.com/docs/guide/sandboxes),
  [snapshots](https://modal.com/docs/guide/sandbox-snapshots)). The sandbox rate is 3× the normal rate
  ([pricing](https://modal.com/pricing)). It is a poor fit for "idle for days, then resume".

#### Fly Machines and Sprites

- **Machines:**
  - **Workspace:** the root filesystem is wiped on every start, so the workspace must live on a volume
    ([overview](https://docs.fly.io/machines/overview)).
  - **Suspend:** it is recommended only up to 2 GB of memory, and the saved state "isn't guaranteed to persist"
    ([suspend](https://docs.fly.io/reference/suspend-resume)).
  - **Price:** cheapest compute, performance-2x with 4 GB at $0.0917/h. Volumes cost $0.15/GB-month even while the
    Machine is stopped ([pricing](https://docs.fly.io/about/pricing)).
  - **Fit:** we would build idle-stop, the API and git ourselves.
- **Sprites:** no custom image is documented. The base is Ubuntu with node, python, go and rust preinstalled
  ([working with sprites](https://docs.fly.io/sprites/working-with-sprites)). It pauses after about 30 s idle and keeps
  its disk ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle)).

#### Keep the sandboxes on Cloudflare and call them over HTTP

- **Isolation:** Cloudflare Containers are Firecracker microVMs. The container is reachable only through our Worker
  ([architecture](https://developers.cloudflare.com/containers/concepts/architecture/)).
- **Persistence:** the Sandbox SDK alone loses the disk when the instance stops, unless code snapshots it (snapshots
  expire after 30 days) ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/),
  [limits](https://developers.cloudflare.com/containers/platform/limits/)). Our `@cloudflare/computer` design already
  avoids that by keeping files in the Durable Object.
- **Price:** Workers Paid is $5 a month, plus $0.000020 per vCPU-second and $0.0000025 per GiB-second
  ([pricing](https://developers.cloudflare.com/containers/platform/pricing/)).
- **What it takes:**
  - linux: a thin Worker exposing `exec / readBytes / write / stat / destroy / clone / push` of `LinuxSandbox` over
    HTTPS, with a bearer token (our code, not Cloudflare's). The ready-made coding-agent guide shows the shape
    ([guide](https://developers.cloudflare.com/sandbox/get-started/build-a-coding-agent-runner/)).
  - nimbus: no new code. `nimbusSandboxes()` takes `endpoint` and `token` and treats `fetch` as optional
    (`src/sandbox/nimbus.ts:5-11`).
- **Fit:** the fastest way to run pi-superagent on OpenOrange with the same sandbox behaviour. It keeps a Cloudflare
  bill and adds a network hop.

#### Nimbus under OpenOrange

- **What Nimbus needs:** one session is "one Cloudflare Durable Object (the supervisor) plus a fabric of Worker Loader
  isolates (facets)", with an R2 cache ([Nimbus README](https://github.com/AshishKumar4/Nimbus)). Resident processes
  are created with `LOADER.get(...).getDurableObjectClass(...)`
  ([workerd-facet-host.ts](https://github.com/AshishKumar4/Nimbus/blob/main/packages/fabric/src/workerd-facet-host.ts)).
- **What OpenOrange lacks:**
  - Worker Loader runs each dynamic Worker in an agentOS VM, and lists `getDurableObjectClass()` as **not supported**.
    It also ignores `limits` and does not support "compiled `WebAssembly.Module` values"
    ([Worker Loader](https://openorange.dev/docs/bindings/worker-loader/)).
  - OpenOrange does support `ctx.facets` ([durable objects](https://openorange.dev/docs/bindings/durable-objects/)).
    The facet classes Nimbus loads from Worker Loader are the gap.
  - A second Worker is reachable only inside one `orange dev` or `orange serve` with repeated `-c`. `orange deploy`
    ships one Worker ([multi-worker](https://openorange.dev/docs/bindings/multi-worker/)).
- **Verdict:** blocked. One-shot runners might work through `getEntrypoint()`, but resident processes cannot. Running
  the Nimbus Worker under `orange serve` was not tested.
- **@nimbus-sh/core:** it runs the Nimbus filesystem and shell in plain Node, but the package itself warns: "Off
  Cloudflare, Nimbus is not a sandbox … To run code you do not trust, run the host in an OS sandbox"
  ([core README](https://github.com/AshishKumar4/Nimbus/tree/main/packages/core)). Not a fit without an outer sandbox.
- **Maintenance:** Nimbus calls itself "a hobby/research project" (README). It has 18 stars, no GitHub releases, and
  its last push was 2026-10-25 (`gh repo view`).

#### agentOS: the Rivet-native replacement for nimbus

- **What it is:** "Tiny, fast, Linux-compatible sandboxes. Powered by WebAssembly". It runs as a library in-process,
  or hosted as a durable Rivet actor reached over HTTP. It is Apache-2.0, has 4.9k stars, and its latest release is
  v0.4.8 (2026-11-12) ([README](https://github.com/rivet-dev/agentos)).
- **Persistence:**
  - Library mode keeps the root filesystem in SQLite (`chunked_sqlite`).
  - Hosted mode has a `durable` root that survives sleep
    ([persistence](https://github.com/rivet-dev/agentos/blob/main/docs/content/docs/persistence.mdx)).
  - OpenOrange's own `agentos` provider keeps VMs **in memory**, so files do not survive an `orange dev` restart
    ([sandbox docs](https://openorange.dev/docs/bindings/sandbox/)). A pi-superagent provider would use the hosted
    durable mode directly.
- **Limits:**
  - No `apt` and no arbitrary binaries. Go, Rust and C++ toolchains need an external sandbox, and inotify is not
    available ([limitations](https://github.com/rivet-dev/agentos/blob/main/docs/content/docs/limitations.mdx)).
  - "agentOS is in beta and is still undergoing security review"
    ([security model](https://github.com/rivet-dev/agentos/blob/main/docs/content/docs/security-model.mdx)).
- **Fit:** the nimbus kind's job ("WebAssembly … cheap and limited", `src/sandbox/port.ts:33`) maps well onto agentOS.
  It has node, python and pip, git, and a registry of coreutils, ripgrep and jq
  ([software](https://github.com/rivet-dev/agentos/tree/main/software)). It runs on the same Rivet nodes, so there is
  no extra vendor. Whether our subagent tool workloads (npm install, git clone of the target repo) run correctly in it
  is UNVERIFIED.

#### Render Sandboxes and Railway Sandboxes

These are the managed sandbox products of the two PaaS hosts in scope.

- **Render Sandboxes** ("in public beta"; "APIs, defaults, and limits might change") ([docs](https://render.com/docs/sandboxes)):
  - **Isolation and images:** "Each Render sandbox runs in its own Firecracker microVM". New sandboxes start "from
    custom images or saved snapshots" ([product page](https://render.com/sandboxes)). Images are imported from a
    registry through Render's import API ([render-examples/sandbox-images](https://github.com/render-examples/sandbox-images)).
  - **Idle model:** idle sandboxes are suspended and resume "automatically when you next interact"
    ([docs](https://render.com/docs/sandboxes)). The idle timeout is at most 24 h or disabled, and a suspended sandbox
    can be resumed for 30 days ([limits](https://render.com/docs/sandboxes-limits)). That matches our idle-stop model
    well. For work items idle longer than 30 days, a snapshot is needed.
  - **Limits:** plans run up to 8 CPU and 16 GB, with 40 GB of writable disk, in one region (Oregon)
    ([limits](https://render.com/docs/sandboxes-limits)).
  - **Network:** outbound traffic to any destination is allowed by default
    ([creating](https://render.com/docs/sandboxes-creating)).
  - **SDK:** TypeScript `@renderinc/sdk` ≥ 1.9.0 ([docs](https://render.com/docs/sandboxes)).
  - **Price:** $0.12 per active CPU-hour, plus provisioned memory at $0.076 an hour for `2c-4g`. Snapshots cost $0.08
    per GB-month ([pricing](https://render.com/pricing)). What a suspended sandbox costs beyond storage is UNVERIFIED.
- **Railway Sandboxes** ([docs](https://docs.railway.com/sandboxes)):
  - **Isolation and images:** "isolated Linux VMs". The base is Ubuntu with git, Node and coding agents. Templates are
    build steps (`.run`, `.withPackages` via apt-get, `.withEnv`, `.workdir`), so `sandbox/Dockerfile` would be
    translated into steps. No Docker image import is documented.
  - **Idle model:** there is no suspend. The idle timeout _destroys_ the sandbox: 30 min by default, 1–120 min on
    Hobby/Pro, or disabled. Persistence is by `checkpoint(name)`, a disk snapshot. A sandbox booted from it keeps the
    files but not the processes. Our idle stop would be "checkpoint, then destroy", and the next use boots from the
    checkpoint. Checkpoints per environment are capped at the plan's sandbox limit: 50 on Hobby, 100 on Pro.
  - **Limits and network:** sizes go up to 8 vCPU and 8 GB on Hobby and 32 vCPU and 32 GB on Pro. Outbound internet is
    available through NAT by default.
  - **API:** a TypeScript SDK with `exec`, `execHttp` and `files`.
  - **Price:** VM rates of $50 per vCPU-month (CPU actually used) and $50 per GB-month (memory in use), plus $0.05 per
    GB of egress (all from [docs](https://docs.railway.com/sandboxes)).
- **Fit:** Render's suspend/resume with custom images fits the linux kind better. Railway's works, at the cost of
  translating the Dockerfile and managing checkpoints.

#### Self-hosted on a KVM host (outside the Railway/Render/Hetzner Cloud constraint)

- **E2B Embed:** the best fit, described above. It has the same SDK as hosted E2B, so the provider only changes its
  endpoint.
- **OpenSandbox in Docker mode with gVisor or Kata:** the second choice.
  - **Features:** a REST server with TS, Python, Go, Java and C# SDKs, and per-sandbox egress policies
    ([README](https://github.com/opensandbox-group/OpenSandbox)).
  - **Docker mode:** "fully supported for secure container runtimes"
    ([secure container](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/secure-container.md)).
  - **Persistence:** snapshots are commit-based, with no memory preservation outside Kubernetes Firecracker
    ([pause-resume](https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/pause-resume.md)).
- **microsandbox:** libkrun microVMs embedded as a library (`npm i microsandbox`), and the README says it is beta
  ([README](https://github.com/superradcompany/microsandbox)). It needs our own HTTP wrapper if the agent node is not
  on the same host.
- **DIY gVisor:** `sudo runsc install` and then `docker run --runtime=runsc`
  ([gVisor Docker quick start](https://gvisor.dev/docs/user_guide/quick_start/docker/)), plus one named volume per
  workspace. `@rivet-dev/sandbox-adapter/docker` already drives `docker run` with any image
  ([docker.ts](https://github.com/rivet-dev/agents/blob/main/packages/sandbox-adapter/src/docker.ts)). It would need a
  `--runtime` option and a volume, and it runs the Docker CLI on the agent node. That node would then need the Docker
  socket, which weakens the host boundary. The server's Docker 29.9.3 has only `runc` and `nvidia` runtimes installed
  today (`docker info`).
- **firecrab:** a single-host Firecracker microVM manager written in Rust.
  - **Install:** one `install.sh` on Linux with `/dev/kvm`, which `denguinho-server` has. It runs as two systemd
    services, `firecrab-helper` (privileged) and `firecrab-api`.
  - **Images and persistence:** it imports OCI images, so the output of our Dockerfile can be used. Each VM gets its
    own persistent disk. VMs can be created, started, stopped, paused and resumed, and pause keeps RAM.
  - **Network:** egress is set per VM, internet or isolated.
  - **API:** REST on `127.0.0.1:5523`: `/api/vms` CRUD, start, stop, pause, resume, ssh-key, and a serial-console
    WebSocket. There is **no exec or file endpoint**. Commands and files go over SSH with the per-VM key from
    `GET /api/vms/{id}/ssh-key`. The docs say the listener is unauthenticated and must stay on loopback, and REST calls
    have a 10-second deadline.
  - **"AI Sandbox":** a dashboard for running Claude Code, Codex or Grok inside a VM, not an API for an external agent.
  - **Project:** Apache-2.0, 60 stars, created 2026-06-29. It has about 2,150 commits, about 1,990 of them by one
    maintainer, and releases every few days (v0.4.4 on 2026-11-07).
  - **Sources:** [README](https://github.com/SteelCrab/firecrab),
    [public-docs/reference/api.md](https://github.com/SteelCrab/firecrab/blob/main/public-docs/reference/api.md),
    [public-docs/guides/ai-sandbox.md](https://github.com/SteelCrab/firecrab/blob/main/public-docs/guides/ai-sandbox.md).
  - **Verdict:** a credible self-hosted backend for the linux kind on our own server. The custom image, persistent disk
    and pause/resume match the idle-stop model.
    - **Work needed:** a `SandboxPort` provider that drives the REST API for the VM lifecycle and SSH/SFTP for exec and
      files. The API must sit behind authentication before anything off-host reaches it.
    - **Risks:** one main maintainer, and the project is very young.
    - **Compared with E2B Embed:** E2B Embed is lighter to integrate, because it has the same SDK as hosted E2B.
- **nehemiah:** Firecracker microVMs with a kernel per machine, jailed, restored from a memory snapshot in about 3 ms.
  - **API:** REST and WebSocket (`/v1/machines`, exec, upload, download, tty, web proxy, branch and fork in about
    35 ms, templates), plus a TypeScript SDK (`nehemiah-sdk`, Effect-native) and an MCP server.
  - **Persistence:** S3-backed persistent volumes outlive a machine. Machines have a TTL by default, with keep-alive
    behind `NEHEMIAH_ALLOW_PERSISTENT`.
  - **Network:** internet access sits behind an egress firewall.
  - **Self-hosting:** the only supported path is a managed runbook. It provisions Latitude.sh bare metal from signed
    releases, with a one-use enrollment grant from a control plane, a WireGuard overlay and nine mandatory telemetry
    settings. The older one-command installers were removed. Guest images are the signed `python` and `desktop` ext4
    images, so a custom toolchain image means building our own signed release (`build-rootfs.sh`,
    `build-template.sh`).
  - **Project:** Apache-2.0, 347 stars, created 2026-06-30, last push 2026-09-19. boringcomputers.com is a showcase,
    not a hosted API.
  - **Sources:** [README](https://github.com/boringcomputers/nehemiah),
    [infra/latitude/README.md](https://github.com/boringcomputers/nehemiah/blob/main/infra/latitude/README.md),
    [nehemiahd/server.go](https://github.com/boringcomputers/nehemiah/blob/main/nehemiahd/server.go),
    [docs/architecture.md](https://github.com/boringcomputers/nehemiah/blob/main/docs/architecture.md).
  - **Verdict:** its features fit the linux kind well. It is young, though, and its self-host path is heavy and tied to
    Latitude.sh and a control plane. It has no OpenOrange adapter, so it would be a new `SandboxPort` provider, and
    custom images need our own release pipeline. Whether it runs on `denguinho-server` without the managed path is
    UNVERIFIED.
- **zeroboot:** a Firecracker snapshot with copy-on-write fork, about 0.8 ms spawn, and KVM isolation. The README calls
  it a "Working prototype... not production-hardened".
  - **Limits:** no networking inside forks (serial I/O only), a single vCPU, and about 15 s to re-snapshot a template.
  - **API:** only `POST /v1/exec` and `/v1/exec/batch` with `{code, language: python|node|javascript, timeout_seconds}`.
    Each call is a fresh fork, so there is no persistent workspace, no file API, no shell and no git.
  - **Project:** Apache-2.0, 2.5k stars, created 2026-03-15, last push 2026-10-18.
  - **Sources:** [README](https://github.com/zerobootdev/zeroboot),
    [docs/API.md](https://github.com/zerobootdev/zeroboot/blob/main/docs/API.md).
  - **Verdict:** it does not fit the linux kind, which needs network for git and gh, a persistent workspace and our
    toolchain image. It does not fit the nimbus kind either, because the agent's tools need a filesystem that persists
    between commands. At most it could be a stateless code-evaluation helper.
- **Avoid:**
  - Daytona OSS: archived ([repo](https://github.com/daytonaio/daytona)).
  - firecracker-containerd: archived; its README points to Kata
    ([repo](https://github.com/firecracker-microvm/firecracker-containerd)).
  - arrakis: no push since 2025-06-02 ([repo](https://github.com/abshkbh/arrakis)).
  - agent-sandbox: needs Kubernetes, which is overkill for one box
    ([repo](https://github.com/kubernetes-sigs/agent-sandbox)).

## Question 2: where OpenOrange can be hosted (Railway, Render or Hetzner Cloud)

**What OpenOrange deploys:** `orange deploy` builds the Worker into a Docker image. Self-hosting means running that
image as nodes with `RIVET_ENDPOINT=https://<namespace>:<token>@<engine-host>`, plus a Rivet control plane
([OpenOrange deploy](https://openorange.dev/docs/deploy/)). `orange deploy` "supports one Worker for now", and several
Workers need `orange serve -c … -c …` ([multi-worker](https://openorange.dev/docs/bindings/multi-worker/)).

**What the Rivet control plane needs:**

- **Software:** the `rivetdev/engine` image (Apache-2.0, [rivet-dev/rivet](https://github.com/rivet-dev/rivet), v3.1.1
  on 2026-11-11).
- **Storage:** one persistent local disk per instance, and one object-storage bucket. The bucket can be S3,
  S3-compatible, GCS or Azure. "There is no database to run and no message bus"
  ([control plane](https://rivet.dev/docs/deploy/self-host/control-plane/)). **No Postgres.**
- **Bucket exception:** the local file-system object backend is for "trying Rivet on one machine". Production uses S3
  or an S3-compatible store such as Hetzner Object Storage or R2
  ([storage](https://rivet.dev/docs/deploy/self-host/control-plane/storage/)).
- **Nodes:** they "need no public URL and no inbound port", and need Node.js 22+
  ([nodes](https://rivet.dev/docs/deploy/self-host/nodes/)).
- **BYOC differs:** the BYOC (Enterprise) page instead shows the operator managing "the Rivet control plane and
  FoundationDB" ([BYOC](https://rivet.dev/docs/deploy/byoc/)).

### KVM and self-hosted sandboxes on each host

| Host                  | `/dev/kvm` / nested virt                                                                                                                                                                          | gVisor (`runsc`)                                                                                                                  | Docker-in-container                                                                                                                                                                                            | Self-hosted sandbox that can run there                                                                                                                      | Managed sandbox on the same host                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Hetzner Cloud VPS** | **No**: "Can I run virtual machines on cloud servers, or rather is nested virtualization possible? No, this is not possible on cloud server" ([FAQ](https://docs.hetzner.com/cloud/servers/faq/)) | **Yes**: we control Docker on the VM; `systrap` needs no KVM ([platforms](https://gvisor.dev/docs/architecture_guide/platforms/)) | Yes (it is our VM)                                                                                                                                                                                             | **OpenSandbox + gVisor**, agent-sandbox on k3s + gVisor, or our own Docker+runsc service. Not E2B Embed, microsandbox, firecrab, nehemiah, zeroboot or Kata | None                                                                   |
| **Railway**           | Not documented; no privileged containers                                                                                                                                                          | Not documented; treat as unavailable (UNVERIFIED)                                                                                 | Not supported per Railway's community forum: "it doesn't support nested containerization" ([station](https://station.railway.com/feedback/allow-services-to-be-run-in-privileged-m-8c66b22b); forum, not docs) | **None**                                                                                                                                                    | **Railway Sandboxes** ([docs](https://docs.railway.com/sandboxes))     |
| **Render**            | Not documented                                                                                                                                                                                    | Not documented (UNVERIFIED)                                                                                                       | Render services are Docker containers ([docker](https://render.com/docs/docker)); privileged mode not documented (UNVERIFIED)                                                                                  | **None**                                                                                                                                                    | **Render Sandboxes**, beta ([docs](https://render.com/docs/sandboxes)) |

On Railway and Render, a sandbox has to come from a managed provider: their own (Railway Sandboxes, Render Sandboxes)
or E2B, Vercel, Daytona and the others in [Comparison: hosted providers](#comparison-hosted-providers).

### Rivet control plane and OpenOrange node on each host

| Host                             | Control plane (self-hosted)                                                                                                                                                                                                                                                                                                                                       | OpenOrange node                                                                                                                                             | Rough monthly cost (our estimate from list prices)                                                                                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hetzner Cloud**                | systemd or Docker on the VPS. The Hetzner guide runs 3 servers with Volumes, a private Network, Object Storage and a Load Balancer ([guide](https://rivet.dev/docs/deploy/self-host/control-plane/hetzner/)). For one user, a single instance on the same VPS, with Object Storage as the bucket                                                                  | Docker on the same VPS; the node guide uses a `cpx32` behind an SSH-only firewall ([nodes/hetzner](https://rivet.dev/docs/deploy/self-host/nodes/hetzner/)) | **CX43 €16.49 + Object Storage €6.49 ≈ €23** for everything including sandboxes ([cost-optimized](https://www.hetzner.com/cloud/cost-optimized), [object storage](https://www.hetzner.com/storage/object-storage)). HA layout: 3 servers + LB €7.49 + bucket              |
| **Railway**                      | One replica, `rivetdev/engine`, a volume at `/var/lib/rivet/log`, and an S3 bucket. "Keep the service at one replica" ([guide](https://rivet.dev/docs/deploy/self-host/control-plane/railway/)). Railway Buckets are S3-compatible at $0.015/GB-month ([buckets](https://docs.railway.com/storage-buckets)); support for Rivet's conditional writes is UNVERIFIED | A service from the repo with `RIVET_ENDPOINT` ([nodes/railway](https://rivet.dev/docs/deploy/self-host/nodes/railway/))                                     | Hobby $5/month includes $5 usage. Services bill $20 per vCPU-month and $10 per GB-month, volumes $0.15/GB-month ([plans](https://docs.railway.com/reference/pricing/plans)). Node at about 1 GB and 0.25 vCPU ≈ $15, control plane ≈ $5–10: **≈ $25–30 before sandboxes** |
| **Render**                       | A Web Service from `rivetdev/engine` with a persistent disk at `/var/lib/rivet/log` ("a service with a disk runs one instance") and an **external** S3 bucket ([guide](https://rivet.dev/docs/deploy/self-host/control-plane/render/)). Render has no object storage on its pricing page, so the bucket comes from elsewhere                                      | A Background Worker (no public URL needed) ([nodes/render](https://rivet.dev/docs/deploy/self-host/nodes/render/))                                          | Instances: 1 CPU/2 GB $25, 2 CPU/4 GB $85. Disks $0.25/GB-month. Workspace tiers $0 or Pro $25 ([pricing](https://render.com/pricing)). Control plane $25 + node $25 + disk ≈ **$52 + bucket, before sandboxes**                                                          |
| **Rivet Cloud** (for comparison) | Rivet runs it: Free $0 (1 control plane node, 1 R-5/R-10 Actor Node), Hobby $18, Team $156                                                                                                                                                                                                                                                                        | On Rivet (R-20, 1 vCPU / 4 GB, $52), or our own nodes: "Bring your own nodes and there is nothing more to pay beyond the control plane"                     | Hobby + R-20 = **$70**, or Hobby $18 + our node elsewhere ([pricing](https://rivet.dev/pricing))                                                                                                                                                                          |

The Railway and Render guides are both single-instance setups "to try Rivet". Rivet points to Kubernetes or VMs with
three or more instances for production ([railway](https://rivet.dev/docs/deploy/self-host/control-plane/railway/),
[render](https://rivet.dev/docs/deploy/self-host/control-plane/render/)). On those two hosts, **Rivet Cloud Hobby
($18) for the control plane plus our node on the PaaS** costs about the same as self-hosting and needs less work.

### Recommended combination per host

Sandbox estimates assume about 40 active sandbox-hours a month at 2 vCPU / 4 GB and roughly 30% CPU. This is our
assumption; adjust to real use.

| Host                            | OpenOrange runs on                                       | Rivet control plane                                                     | linux sandbox                                                                                                   | nimbus sandbox                                                                                        | ≈ monthly                                   |
| ------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **Hetzner Cloud (recommended)** | `orange serve` in Docker on one **CX43**                 | Single instance on the same VPS, durable copy in Hetzner Object Storage | **OpenSandbox + gVisor** on the same VPS: named volume per sandbox, idle stop and recreate                      | Same gVisor backend with a slim image and small limits. Or Nimbus kept on Cloudflare over HTTPS (+$5) | **€23** (+$5 if Nimbus stays on Cloudflare) |
| **Render**                      | Background Worker 1 CPU / 2 GB ($25)                     | Rivet Cloud Hobby ($18)                                                 | **Render Sandboxes** `2c-4g` from our imported image, idle suspend/resume (≈ $0.15/h → ≈ $6 + snapshot storage) | Render Sandbox `1c-2g`, or Nimbus on Cloudflare                                                       | **≈ $50** (beta product, Oregon only)       |
| **Railway**                     | Service at about 1 GB / 0.25 vCPU (≈ $15, Hobby $5 plan) | Rivet Cloud Hobby ($18)                                                 | **Railway Sandboxes** from a step-built template, checkpoint then destroy on idle (≈ $0.15–0.35/h → ≈ $6–14)    | Small Railway Sandbox, or Nimbus on Cloudflare                                                        | **≈ $45–55**                                |

**Across hosts:** hosted E2B can replace the per-host sandbox on any of them. It costs about $0.17/h plus Pro at
$150 a month for 24 h sessions; Hobby allows 1 h continuous runs, reset on resume ([pricing](https://e2b.dev/pricing)).
Vercel Sandbox is the same kind of alternative.

**Access in front of the chat:** `src/auth.ts:245` verifies Cloudflare Access's `Cf-Access-Jwt-Assertion`. That keeps
working off Cloudflare only if traffic still passes through Access, for example a Cloudflare Tunnel to the node. This is
an inference and UNVERIFIED.

### Outside the constraint

- **BYOC:** Rivet manages the stack inside your AWS, GCP or Azure VPC as Enterprise Edition
  ([BYOC](https://rivet.dev/docs/deploy/byoc/)).
- **Kubernetes:** Rivet's guide for "a production cluster"
  ([control plane](https://rivet.dev/docs/deploy/self-host/control-plane/)).
- **`denguinho-server`:** a KVM host, so E2B Embed would run there. It has about 9 GiB of free RAM against E2B Embed's
  12 GiB recommendation.

None of these is in scope under the Railway/Render/Hetzner Cloud constraint.

## What a migration would change in pi-superagent

This follows the recommended route, gVisor on a Hetzner Cloud VPS. On Render, Railway or E2B, only the provider file
and secrets differ.

- **`wrangler.jsonc`:**
  - Replace `exports` with `migrations` (`new_sqlite_classes: ["Session", "LinuxSandbox", "SessionIndex"]`), because
    `exports` stops `orange dev` ([configuration](https://openorange.dev/docs/bindings/configuration/)).
    `orange migrate` also requires classes in `new_sqlite_classes` with a binding
    ([migrate source doc](https://github.com/rivet-dev/open-orange/blob/main/docs/migrate.mdx)).
  - Remove `containers`, because OpenOrange runs no container images.
  - Keep `LINUX_SANDBOX` as a plain Durable Object binding: it holds the idle alarm.
  - Replace the current cross-Worker sandbox Durable Object bindings with the chosen provider integration.
  - Review `observability` and the Cloudflare `ACCESS_*` vars.
- **`src/sandbox/linux.ts`:** keep `LinuxSandbox` as a Durable Object and `LinuxSandboxCore` unchanged. Replace the
  `@cloudflare/computer` adapter with one over the OpenSandbox TS SDK (`@alibaba-group/opensandbox`):
  - Map `exec` to `commands.run` with cwd, env and timeout; a timeout reports exit code 124, as today.
  - Map `readFile`, `writeFile`, `mkdir` and `lstat` to `files.*` or `exec`.
  - `stopContainer` deletes the sandbox and keeps the named volume `pi-ws-<id>`.
  - `deleteStorage` also deletes the volume.
  - Clone and push run in the sandbox with `GH_TOKEN` in the command environment, so the `git` field on the port can
    go.
- **`sandbox/Dockerfile`:** drop the `computerd` stage, `fuse3`/`libfuse2t64`, `ENTRYPOINT` and
  `PORT/MOUNT_POINT/FUSE_MOUNT`. Build the image on the VPS, or push it to a registry the VPS pulls from. CI builds this
  image instead of Wrangler.
- **`src/session.ts:239-250`:**
  - nimbus: either the same OpenSandbox provider with a slim image and small limits, or a new authenticated HTTP
    adapter in the Cloudflare sandbox Worker plus a remote `SandboxPort` client in the agent. The current
    `nimbusSandboxes(nimbus)` factory cannot take an endpoint/token. Implement and verify exec, files, lifecycle and
    keyed durable runs across that adapter before removing local bindings; this remote path is **UNVERIFIED**.
  - New secrets: the OpenSandbox server URL and API key.
- **The VPS (outside the repo):**
  - `runsc install`, then OpenSandbox server with `secure_runtime = "gvisor"`.
  - The Rivet engine with Object Storage.
  - The `orange serve` image with `RIVET_ENDPOINT`.
  - TLS and Access (a Cloudflare Tunnel is one option), and backups.
- **Data:** active work-item workspaces live in `LinuxSandbox` storage in `@cloudflare/computer`'s format. They do not
  migrate, so finish or drop open work items before switching. `orange migrate` moves the SQLite-backed `Session` and
  `SessionIndex` objects ([migrate](https://github.com/rivet-dev/open-orange/blob/main/docs/migrate.mdx)).

## Claims not verified

- **gVisor on the VPS:** runsc on a Hetzner Cloud VPS in practice; Chromium's own sandbox under gVisor; Rust
  toolchains and ffmpeg under gVisor. The docs support them, but nothing was run.
- **Sizing:** the built image size, and the memory the Rivet engine and node take on the VPS.
- **OpenSandbox:** how the SDK reaches a Docker-mode sandbox's exec and file endpoint, whether through the server or
  directly. Running everything on one host avoids the question.
- **Railway and Render:** that they offer no KVM, gVisor or privileged mode. The docs say nothing, and the Railway
  evidence is a community-forum post.
- **Railway Buckets:** support for Rivet's conditional writes.
- **Render Sandboxes:** what a suspended sandbox costs beyond snapshot storage, and whether it is available on the $0
  workspace tier.
- **E2B:** time to create a new sandbox, storage charges for paused sandboxes, and the image size against its disk.
- **Nimbus:** whether the Worker partly works under `orange serve`. One-shot runners use `getEntrypoint()`, which is
  supported, but nothing was run.
- **Others:** agentOS's handling of our subagent workloads; whether Rivet's Free plan cap counts our own nodes; BYOC
  prices; Freestyle self-hosting; Fly Machines egress defaults and maximum run length.
- **Access:** Cloudflare Access in front of a non-Cloudflare origin.
- **PaaS estimates:** the Railway and Render monthly figures are our estimates from list rates under an assumed load,
  not quotes.
