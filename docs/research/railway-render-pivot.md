# Running pi-superagent's Workers code on Railway or Render

Research date: 2026-11-17. This builds on [openorange-sandboxes.md](https://github.com/0x7067/pi-superagent/pull/62)
(PR #62, 2026-11-16) and reuses its cited findings; a claim marked "(PR #62)" carries that document's source. Paths
without a URL are files in this repository at `main` `62a7ddf`. Anything marked **UNVERIFIED** has no primary source
behind it or was not run. Prices are list prices on the research date; every monthly total is an **estimate**.

Scope: the Workers code stays. The question is which Workers-compatible runtime can host it on Railway or Render, and
whether the better first step is a hybrid where the Worker stays on Cloudflare and only the sandboxes move.

## 1. Bottom line

- **Recommended host: celld on Railway.** [celld](https://celld.dev) (Deno, Apache-2.0, v0.6.3) runs a Wrangler project's
  Workers, SQLite Durable Objects, alarms, hibernatable WebSockets, static assets and service bindings from the
  `wrangler.json` you already have ([compatibility](https://celld.dev/docs/cloudflare-compat)). It runs as one container
  (`ghcr.io/denoland/celld`) with all durable state in an S3-compatible bucket, and it needs no KVM, privileged mode or
  volume ([README](https://github.com/denoland/celld#container), [docs](https://celld.dev/docs)).
- **Why Railway over Render:** Railway Buckets run on Tigris, which celld qualifies, and bill no API operations
  ([buckets](https://docs.railway.com/storage-buckets),
  [guarantees](https://github.com/denoland/celld/blob/main/docs/guarantees.md)). That matters, because a single celld
  node writes every Durable Object commit to the bucket. Render has no object storage, so it needs an external bucket
  (R2 or Tigris).
- **Do the hybrid first.** Keep the Worker on Cloudflare and move only the `linux` sandbox to **Railway Sandboxes**
  through a new `SandboxPort` provider. celld on Railway cannot run `containers` (it needs a Docker daemon on the node),
  so this provider is needed for the move anyway. Building it first proves the sandbox while production stays on
  Cloudflare.
- **Sandboxes:**
  - **linux:** Railway Sandboxes on Railway; Render Sandboxes on Render.
  - **nimbus:** stays on Cloudflare. It keeps its service binding during the hybrid, and moves to HTTPS (Workers Paid,
    $5) once the Worker leaves.
- **Estimated monthly cost** at about 40 active sandbox-hours a month:
  - Today on Cloudflare: about **$12** at that assumed load. **Measured on 2026-11-17** for 2026-10-17 to 2026-11-16
    (Cloudflare GraphQL Analytics): the account stayed inside every Workers Paid allowance, so it paid **$5**.
    - Containers: about 1.7 instance-hours, mostly on `standard-2`. That is 10.0 of 25 included GiB-hours,
      11.4 of 375 vCPU-minutes and 20.1 of 200 GB-hours.
    - Durable Objects: about 2,840 GB-s, about 756k rows read and 170k rows written.
    - Workers: under 3,000 requests.
    - R2: 0.21 GB stored.

    The sandbox has run about 1.7 hours a month, not 40. The instance moved to `standard-4` on 2026-11-17, so the
    included memory now covers about 2 instance-hours a month. Each further hour costs about $0.11 for memory and disk,
    plus up to $0.29 for CPU when it is fully busy.

  - Hybrid: about **$16**.
  - celld on Railway with Nimbus still on Cloudflare: about **$23**.
- **Main risks:**
  - celld is a beta (["not safe for hostile multi-tenant use"](https://github.com/denoland/celld/blob/main/docs/security.md)).
  - Its Node built-in coverage is partial, and whether `@earendil-works/pi-durable` and its dependencies run on it is
    UNVERIFIED. A one-day spike settles this.
  - A single node waits about 90 ms for the bucket on each Durable Object write ([celld.dev](https://celld.dev)).
  - Railway Sandboxes have no suspend, so idle stop becomes "checkpoint, then destroy".
  - Cloudflare Access only protects a hostname on an active Cloudflare zone.

## 2. Comparison tables

### 2.1 Workers-compatible runtimes on Railway or Render

What the current config uses (`wrangler.jsonc`):

- The agent exports `Session` and `SessionIndex`; `LinuxSandbox` and Nimbus live in the separate sandbox Worker
  (`src/sandboxes.ts`, `wrangler.sandboxes.jsonc`).
- `containers` for `LinuxSandbox`, a service binding `NIMBUS`, `assets` (SPA, `run_worker_first: ["/api/*"]`);
- `version_metadata`, `observability`, `vars`, and `env.verify`.

| Option                                 | Runs on Railway/Render?                                                                                                                                                                                                                                 | DO + SQLite, alarms, WS hibernation                                                                                                                                                           | `containers`                                                                                                                                    | Service binding to `pi-superagent-nimbus`                                                                                      | `assets`                                                                                                                                                      | `exports`                                                                                                                                                         | `version_metadata`                                                      | Data migration from Cloudflare                                                                                                                        | Maturity                                                                                                                                   | Verdict                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **celld**                              | **Yes.** Stock image, plain process, state in a bucket ([README](https://github.com/denoland/celld#container)). No KVM or privileged mode; only the containers feature needs a Docker socket ([containers](https://celld.dev/docs/services/containers)) | **Yes.** `getByName`, `setAlarm`, `acceptWebSocket` with hibernation, SQL ([DO doc](https://github.com/denoland/celld/blob/main/docs/services/durable-objects.md))                            | Experimental; needs a Docker or Podman daemon on the node ([containers](https://celld.dev/docs/services/containers)). **Not on Railway/Render** | Only within one app; "a fleet runs one application" ([limitations](https://celld.dev/docs/limitations)). Nimbus moves to HTTPS | **Yes** (`directory`, `not_found_handling`, `run_worker_first`) ([static assets](https://github.com/denoland/celld/blob/main/docs/services/static-assets.md)) | **No.** Unknown top-level keys stop the deploy; use `migrations` ([compat](https://celld.dev/docs/cloudflare-compat#wrangler-configuration))                      | **No** (not an accepted key); use a var                                 | None documented                                                                                                                                       | Beta v0.6.3; 6.3k stars; release 2026-10-21 (`gh repo view denoland/celld`)                                                                | **Recommended**                                                                                    |
| **OpenOrange**                         | Yes. Node container plus a Rivet control plane, self-hosted on the platform or Rivet Cloud ([deploy](https://openorange.dev/docs/deploy/))                                                                                                              | Yes; hibernation "Partial. Emulated" ([DOs](https://openorange.dev/docs/bindings/durable-objects/))                                                                                           | Only `cloudflare/sandbox` images on E2B/Daytona/Freestyle (PR #62)                                                                              | Partial, only inside one `orange serve` ([config](https://openorange.dev/docs/bindings/configuration/))                        | Yes                                                                                                                                                           | **Stops `orange dev`** ([config](https://openorange.dev/docs/bindings/configuration/))                                                                            | **Yes** ([config](https://openorange.dev/docs/bindings/configuration/)) | **Yes**: `orange migrate` copies each SQLite DO on first request ([migrate.mdx](https://github.com/rivet-dev/open-orange/blob/main/docs/migrate.mdx)) | 1.0.3; repo created 2026-11-12 (`gh repo view`)                                                                                            | Second choice: two components to run, and about $25–30 before sandboxes (PR #62)                   |
| **workerd, self-hosted**               | Yes, as a container with a volume for `localDisk` DO storage ([workerd.capnp](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp))                                                                                        | Yes, in a hand-written Cap'n Proto config; cluster mode is experimental and bucket-backed ([workerd.capnp](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp)) | Container engine required; not on Railway/Render                                                                                                | Yes, in Cap'n Proto                                                                                                            | `--experimental` only in Wrangler mode ([README](https://github.com/cloudflare/workerd#configuring-workerd))                                                  | Yes in Wrangler mode, but that mode refuses `services`, `containers` and `version_metadata` ([README](https://github.com/cloudflare/workerd#configuring-workerd)) | No                                                                      | None                                                                                                                                                  | Cloudflare's runtime; "not a hardened sandbox" ([README](https://github.com/cloudflare/workerd#warning-workerd-is-not-a-hardened-sandbox)) | Fallback: one instance on a volume, so a restart takes the app down and the config is hand-written |
| **Miniflare / `wrangler dev`**         | Technically                                                                                                                                                                                                                                             | Simulated                                                                                                                                                                                     | —                                                                                                                                               | —                                                                                                                              | —                                                                                                                                                             | —                                                                                                                                                                 | —                                                                       | —                                                                                                                                                     | Cloudflare calls Miniflare "a simulator for developing and testing" ([docs](https://developers.cloudflare.com/workers/testing/miniflare/)) | **Unsuitable for production.** Built for development, not hosting                                  |
| **Hybrid: Worker stays on Cloudflare** | Only the sandboxes run there                                                                                                                                                                                                                            | Unchanged                                                                                                                                                                                     | Replaced by a `SandboxPort` over HTTPS                                                                                                          | Unchanged                                                                                                                      | Unchanged                                                                                                                                                     | Unchanged                                                                                                                                                         | Unchanged                                                               | None needed                                                                                                                                           | Production today                                                                                                                           | **Best first step** (section 2.4)                                                                  |

Other projects, one line each:

- [groundflare](https://github.com/solcreek/groundflare): "Wrangler-like DX for self-hosted workerd". 6 stars, last
  release 2026-05-21. A wrapper over workerd with the same limits.
- [serverless-objects](https://github.com/directionally-local/serverless-objects): "Run Cloudflare Workers and Durable
  Objects apps on your own hardware". 0 stars, created 2026-10-17. Too new.
- [combd](https://github.com/jtwebman/combd): "Self-hosted Durable Objects in Rust: sandboxed Wasm cells". Not a
  Workers JS runtime, 1 star.
- Rivet actors through `rivetkit` directly: a rewrite away from the Workers API, which is out of scope.

### 2.2 How pi-superagent's config maps onto celld

| `wrangler.jsonc` today                                                           | On celld                                                                                                                                                                                                     | Change needed                                                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `exports` for `Session`, `LinuxSandbox`, `SessionIndex`                          | Rejected; `migrations` with `new_sqlite_classes` only ([DO doc](https://github.com/denoland/celld/blob/main/docs/services/durable-objects.md))                                                               | A celld config with `migrations: [{tag: "v1", new_sqlite_classes: [...]}]`                                                |
| `containers` (LinuxSandbox, `standard-4`)                                        | Needs a Docker daemon on the node ([containers](https://celld.dev/docs/services/containers)); Railway/Render have none (PR #62)                                                                              | Railway Sandboxes provider (hybrid step)                                                                                  |
| `services: NIMBUS`                                                               | Another app's Worker is not reachable as a binding ([limitations](https://celld.dev/docs/limitations))                                                                                                       | `nimbusSandboxes({ endpoint: <nimbus URL>, token })` without `fetch` (`src/sandbox/nimbus.ts:5-11`)                       |
| `assets` (no `directory`, `app/dist` via Vite `publicDir`, `vite.config.ts`)     | Accepted keys: `directory`, `binding`, `html_handling`, `not_found_handling`, `run_worker_first` ([static assets](https://github.com/denoland/celld/blob/main/docs/services/static-assets.md))               | Add `"directory": "app/dist"`                                                                                             |
| `version_metadata` (`env.VERSION.tag`, `src/index.ts:101`, `src/session.ts:266`) | Not an accepted key ([compat](https://celld.dev/docs/cloudflare-compat#wrangler-configuration))                                                                                                              | Read `env.VERSION?.tag ?? env.VERSION_TAG`; the deploy script writes `VERSION_TAG`                                        |
| `observability`                                                                  | Not accepted. `CELLD_OTEL=1` writes traces and logs as Parquet to the bucket, or to an OTLP collector ([telemetry](https://github.com/denoland/celld/blob/main/docs/telemetry.md))                           | Omit the key; set `CELLD_OTEL`; Railway keeps stdout logs                                                                 |
| `env.verify`                                                                     | Not accepted                                                                                                                                                                                                 | A second bucket prefix (`s3://bucket/verify`) is a second fleet ([docs](https://celld.dev/docs#configure-object-storage)) |
| Secrets (`wrangler secret`)                                                      | Only `vars` in the deployed config. `CELLD_VAR_*` and `CELLD_VARS_FILE` are removed ([env_vars.rs](https://github.com/denoland/celld/blob/main/crates/celld/env_vars.rs))                                    | CI writes secrets into the generated config at deploy time; they rest in the bucket                                       |
| `compatibility_flags: ["nodejs_compat"]`                                         | Accepted without effect. `node:*` is partial: `node:crypto` lacks ciphers, `node:fs` is minimal, other modules throw on first call ([compat](https://celld.dev/docs/cloudflare-compat#nodejs-compatibility)) | **Spike:** check that pi-durable, chord, pi-ai, yaml and `@platformatic/vfs` load                                         |
| `WorkspaceProxy` export (`src/index.ts:12`)                                      | Belongs to `@cloudflare/computer`                                                                                                                                                                            | Removed with the hybrid step                                                                                              |

### 2.3 Sandboxes × platform

Requirements of the `linux` kind:

- an image from `sandbox/Dockerfile` with mise toolchains, gh, chromium, ffmpeg, Rust and Exact (about 10 GB according
  to `src/sandbox/linux.ts:19`);
- files that persist across idle stops (`IDLE_STOP_MS`, 10 min, `src/sandbox/linux-core.ts:6`);
- outbound internet access and `git push`.

Rates are for 2 vCPU / 4 GB, one hour, as computed in PR #62 unless cited here.

| Provider               | Custom image                                                                                                                                                                                                                                                                                                                                                                    | Persistence / suspend                                                                                                                                                                                                                                     | Cold start                                                                | Node API                                                                                                                                               | Price                                                                                                                                                                          | Maturity                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **Railway Sandboxes**  | Template = ordered steps (`.run`, `.withPackages` via apt, `.withEnv`, `.workdir`), Ubuntu base; no image import ([docs](https://docs.railway.com/sandboxes))                                                                                                                                                                                                                   | **No suspend.** Idle timeout destroys (30 min default, 1–120 min, or off); `checkpoint(name)` snapshots the disk and `Sandbox.create(name)` boots from it; checkpoints capped at 50 per environment on Hobby ([docs](https://docs.railway.com/sandboxes)) | Template builds are cached and forked; seconds not published (UNVERIFIED) | `railway` TS SDK (Node 22+), `execHttp` without WebSocket (16,000-byte output cap, 10 min max), `files.*` ([docs](https://docs.railway.com/sandboxes)) | $50 per vCPU-month of CPU used + $50 per GB-month of memory in use, $0.05/GB egress ([plans](https://docs.railway.com/pricing/plans#vm-pricing))                               | GA; Hobby max 8 vCPU / 8 GB ([docs](https://docs.railway.com/sandboxes#sandbox-size))         |
| **Render Sandboxes**   | Imported registry images exist ("custom images", [product](https://render.com/sandboxes); import API used by [render-examples/sandbox-images](https://github.com/render-examples/sandbox-images)) but are absent from the public SDK reference. Documented path: set up once, capture a filesystem snapshot, restore ([snapshots](https://render.com/docs/sandboxes-snapshots)) | **Idle suspend (5 min–24 h), auto-resume on exec or file transfer, resumable for 30 days** ([creating](https://render.com/docs/sandboxes-creating#idle-timeout), [limits](https://render.com/docs/sandboxes-limits))                                      | Not published (UNVERIFIED)                                                | `@renderinc/sdk` ≥ 1.9.0 ([docs](https://render.com/docs/sandboxes)); REST endpoints ([API](https://api-docs.render.com/reference/list-sandboxes))     | $0.12 per active CPU-hour + $0.076/h memory for `2c-4g`; snapshots $0.08/GB-month; available on the $0 Hobby workspace, 100 concurrent ([pricing](https://render.com/pricing)) | **Public beta**, Oregon only, 40 GB disk ([limits](https://render.com/docs/sandboxes-limits)) |
| E2B                    | `fromImage` any registry image (PR #62)                                                                                                                                                                                                                                                                                                                                         | Pause keeps disk and memory, "indefinitely"; auto-resume (PR #62)                                                                                                                                                                                         | Resume about 1 s (PR #62)                                                 | `e2b` TS SDK                                                                                                                                           | ≈ $0.17/h; Pro $150/mo for 24 h sessions (PR #62)                                                                                                                              | GA                                                                                            |
| Daytona (hosted)       | Dockerfile → snapshot (PR #62)                                                                                                                                                                                                                                                                                                                                                  | Auto-stop keeps disk; archive after 7 days; 10 GB default disk (PR #62)                                                                                                                                                                                   | UNVERIFIED                                                                | TS SDK                                                                                                                                                 | ≈ $0.17/h (PR #62)                                                                                                                                                             | GA; OSS archived (PR #62)                                                                     |
| Modal                  | `Image.from_dockerfile` in Python; JS uses prebuilt images (PR #62)                                                                                                                                                                                                                                                                                                             | No pause; 24 h max (PR #62)                                                                                                                                                                                                                               | UNVERIFIED                                                                | JS SDK                                                                                                                                                 | ≈ $0.24/h (PR #62)                                                                                                                                                             | GA; weak fit                                                                                  |
| Vercel Sandbox         | Dockerfile → OCI via `vercel vcr build` (PR #62)                                                                                                                                                                                                                                                                                                                                | Stop snapshots the filesystem; any call resumes; snapshots expire after 30 days by default (PR #62)                                                                                                                                                       | UNVERIFIED                                                                | `@vercel/sandbox`                                                                                                                                      | ≈ $0.11–0.34/h (PR #62)                                                                                                                                                        | GA                                                                                            |
| Fly Machines / Sprites | Machines: any OCI image; Sprites: no custom image (PR #62)                                                                                                                                                                                                                                                                                                                      | Machines: volume; Sprites pause after about 30 s (PR #62)                                                                                                                                                                                                 | UNVERIFIED                                                                | REST                                                                                                                                                   | ≈ $0.09/h Machines (PR #62)                                                                                                                                                    | GA / new                                                                                      |

**Pick per platform:**

- **On Railway: Railway Sandboxes.** One bill, it draws from the plan's included usage, and it is GA. The cost is the
  checkpoint-then-destroy idle model and translating the Dockerfile into template steps. E2B is the fallback if
  checkpoints prove slow.
- **On Render: Render Sandboxes.** Its suspend/resume matches `LinuxSandboxCore`'s idle stop directly, but it is a beta
  in one region.

**nimbus kind.** It is used in two places:

- Subagents that the main conversation spawns: `SandboxAssignment` without `kind` falls back to nimbus
  (`src/subagents.ts:621`, `src/sandbox/port.ts:52-53`), and the sandbox is destroyed when the subagent finishes
  (`src/subagents.ts:460`).
- Work items only when `.pi/superagent.yml` says `sandbox: nimbus` (`src/github/config.ts:90`). This repository's own
  config uses `linux`.

Decision: **keep Nimbus on Cloudflare.**

- During the hybrid it keeps the current sandbox Worker and its Durable Object bindings. A later HTTPS cutover
  needs a new authenticated HTTP adapter in that Worker and a remote `SandboxPort` client. The current
  `nimbusSandboxes(nimbus)` takes a `Nimbus` instance, and `src/sandboxes.ts` returns 404 for HTTP. The adapter must
  preserve exec, files, lifecycle and keyed durable runs, with authentication and recovery verified before cutover;
  this integration is **UNVERIFIED**, rather than an endpoint/token switch on the existing factory.
- Dropping it for a small linux sandbox (1 vCPU / 1–2 GB) is the later step if Cloudflare should go entirely. It costs
  one create per subagent, and that create time is UNVERIFIED.
- celld does support `worker_loaders` with `getDurableObjectClass()` and facets
  ([dynamic workers](https://celld.dev/docs/services/dynamic-workers)), unlike OpenOrange. Even so, Nimbus should not
  move onto celld:
  - `nimbus/wrangler.jsonc` uses `limits`, `alias` and `placement`, which celld refuses.
  - celld's loaded isolate runs in the loader's process and "makes no claim about V8 escape safety", which is a weaker
    boundary for model-written code.

### 2.4 Hybrid versus today's Cloudflare Containers

Assumptions:

- 40 sandbox-hours a month (including the idle tail before a stop) at an average of 1 vCPU actively used;
- Railway bills about 3 GB of memory in use;
- Render and Cloudflare bill provisioned memory.

All figures are **estimates**.

| Setup                                                                    | Sandbox cost                                                                                                                                                                                                                                                                             | Fixed cost                                                                                                       | ≈ Monthly    | Effort                                                            |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------- |
| **Today: Cloudflare Containers `standard-4`** (4 vCPU, 12 GiB, 20 GB)    | Memory (480 − 25 included) GiB-h × $0.009 = $4.10; CPU (2,400 − 375 included) vCPU-min × $0.0012 = $2.43; disk (800 − 200) GB-h × $0.00025 = $0.15. CPU billed on active use, memory and disk on provisioned ([pricing](https://developers.cloudflare.com/containers/platform/pricing/)) | Workers Paid $5                                                                                                  | **≈ $12**    | —                                                                 |
| **Hybrid, Railway Sandboxes** (≈ 4 vCPU / 4–8 GB ceiling, billed on use) | 40 vCPU-h × $0.0694 + 120 GB-h × $0.0694 = $11.11; checkpoint storage price not published (UNVERIFIED)                                                                                                                                                                                   | Workers Paid $5 + Railway Hobby $5, which includes $5 of usage ([plans](https://docs.railway.com/pricing/plans)) | **≈ $16**    | One provider file + template build + tests (section 4, steps 1–3) |
| **Hybrid, Render Sandboxes `4c-8g`** (`2c-4g`)                           | 40 × $0.12 + 40 × $0.152 = $10.88 ($7.84); 10 GB base snapshot $0.80 ([pricing](https://render.com/pricing))                                                                                                                                                                             | Workers Paid $5; Render Hobby $0                                                                                 | **≈ $14–17** | Same, plus building the image as a snapshot                       |

The hybrid costs about the same as today. Its value:

- it removes the Cloudflare Containers beta and `@cloudflare/computer` from the critical path;
- the same provider is required for any Railway/Render host.

**What it costs in behaviour:**

- The harness clone and push move into the sandbox, so the GitHub token enters the sandbox. Workers already receive
  `GH_TOKEN` (`src/chat.ts:177-195`), so the marginal change is small. Today, `#gitFetch` keeps the token out of the
  container (`src/sandbox/linux.ts:32-45`).
- Railway's 8 GB memory ceiling on Hobby is below today's 12 GiB. Rust/Exact builds may need Pro (32 GB) or Render
  `4c-8g`/`8c-16g`.
- **Sandbox isolation:** Railway Sandboxes are "fully isolated virtual machine[s]" and Render Sandboxes are Firecracker
  microVMs ([Railway](https://docs.railway.com/sandboxes#how-it-works), [Render](https://render.com/sandboxes)), at
  least as strong as today's Cloudflare Firecracker containers (PR #62).
- **A self-deployed sandbox service is weaker.** Without KVM or a Docker daemon on Railway/Render, a sandbox service we
  deploy ourselves would run the worker's commands as processes inside one platform container. Two work items would
  then share a kernel, filesystem namespace and user, so the boundary is only the platform's container around that one
  service. A Railway service per sandbox (created through the API) would give one container each, but that is our own
  orchestration. Neither beats the managed VMs above.

### 2.5 Platform facts (Railway vs Render) for a celld node

| Need                                                                                                                                   | Railway                                                                                                                                                                                                                                                                                                                                                                                                 | Render                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy a container image / Dockerfile from GitHub                                                                                      | Yes ([Dockerfiles](https://docs.railway.com/builds/dockerfiles))                                                                                                                                                                                                                                                                                                                                        | Yes: build from a Dockerfile or pull a registry image ([docker](https://render.com/docs/docker))                                                                                |
| Object storage for celld                                                                                                               | **Railway Buckets on Tigris**, $0.015/GB-month, all S3 operations free ([buckets](https://docs.railway.com/storage-buckets)); Tigris is a qualified celld store ([guarantees](https://github.com/denoland/celld/blob/main/docs/guarantees.md))                                                                                                                                                          | None on the pricing page ([pricing](https://render.com/pricing)); use R2: 1M Class A ops/month free, then $4.50/M ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)) |
| Persistent disk                                                                                                                        | Optional for celld. Volumes: one per service, no replicas, "a small amount of downtime when re-deploying" ([volumes](https://docs.railway.com/volumes/reference))                                                                                                                                                                                                                                       | Disk: single instance, no zero-downtime deploys, no custom shutdown delay ([disks](https://render.com/docs/disks)). **Verified.** Not needed by celld                           |
| WebSockets / timeouts                                                                                                                  | WebSockets "can stay open indefinitely, even while idle"; HTTP requests up to 15 min if data flows ([specs](https://docs.railway.com/networking/public-networking/specs-and-limits))                                                                                                                                                                                                                    | No fixed WebSocket timeout; closed when the instance is replaced ([websocket](https://render.com/docs/websocket))                                                               |
| Graceful shutdown (celld needs > 40 s, `CELLD_SHUTDOWN_TOTAL_MS`)                                                                      | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` ([teardown](https://docs.railway.com/deployments/deployment-teardown))                                                                                                                                                                                                                                                                                            | Shutdown delay default 30 s, extendable ([deploys](https://render.com/docs/deploys))                                                                                            |
| Restart without limit (celld requires it, [guarantees](https://github.com/denoland/celld/blob/main/docs/guarantees.md#the-supervisor)) | "Always" on paid plans ([restart policy](https://docs.railway.com/deployments/restart-policy))                                                                                                                                                                                                                                                                                                          | Automatic restarts (UNVERIFIED in docs)                                                                                                                                         |
| Cheapest fitting instance                                                                                                              | Usage-based: $10/GB-month RAM, $20/vCPU-month; Hobby $5 includes $5 ([plans](https://docs.railway.com/pricing/plans))                                                                                                                                                                                                                                                                                   | Starter 512 MB $7, Standard 2 GB $25 ([pricing](https://render.com/pricing))                                                                                                    |
| Managed Postgres / Redis (not needed by celld)                                                                                         | Postgres template, usage-billed (UNVERIFIED price)                                                                                                                                                                                                                                                                                                                                                      | Postgres from $6, Key Value from $10 ([pricing](https://render.com/pricing))                                                                                                    |
| Private networking                                                                                                                     | `SERVICE.railway.internal` over WireGuard ([private networking](https://docs.railway.com/networking/private-networking))                                                                                                                                                                                                                                                                                | Same-region private network ([private network](https://render.com/docs/private-network))                                                                                        |
| Cron / background workers                                                                                                              | Cron services ([cron](https://docs.railway.com/cron-jobs)); not needed, DO alarms run in celld                                                                                                                                                                                                                                                                                                          | Cron jobs and background workers ([pricing](https://render.com/pricing)); not needed                                                                                            |
| Preview environments                                                                                                                   | PR environments, each with its own bucket instance ([environments](https://docs.railway.com/environments), [buckets](https://docs.railway.com/storage-buckets#buckets-in-environments))                                                                                                                                                                                                                 | Full-stack previews need Pro ($25/mo) ([previews](https://render.com/docs/preview-environments))                                                                                |
| Secrets                                                                                                                                | Variables, with sealed variables never shown in UI/API ([variables](https://docs.railway.com/variables))                                                                                                                                                                                                                                                                                                | Environment variables and secret files ([pricing](https://render.com/pricing))                                                                                                  |
| GitHub webhook reaches the service                                                                                                     | Public domain over HTTPS; `X-Forwarded-Proto: https`, `X-Forwarded-Host` set ([specs](https://docs.railway.com/networking/public-networking/specs-and-limits))                                                                                                                                                                                                                                          | Public `onrender.com` or custom domain ([web services](https://render.com/docs/web-services))                                                                                   |
| Replacement for Cloudflare Access                                                                                                      | Keep Access: put a custom hostname on an active Cloudflare zone in front of the origin. Access needs an "active domain on Cloudflare" and the origin must validate the token ([Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)). `src/auth.ts:142-195` already validates the JWT, and the admin and device tokens keep working | Same                                                                                                                                                                            |

**Estimated monthly totals per platform (one user, about 40 active sandbox-hours):**

| Platform            | Pieces                                                                                                                                                                               | ≈ Monthly (estimate)                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Railway, celld**  | Hobby $5 (includes $5) + celld at about 0.5 GB / 0.1 vCPU ≈ $7 (UNVERIFIED; measure) + bucket ≈ $0.05 + Railway Sandboxes ≈ $11.11 → Railway bill ≈ $18; + Nimbus on Workers Paid $5 | **≈ $23** (≈ $19–20 if Nimbus is dropped) |
| **Render, celld**   | Hobby $0 + web service $7 (512 MB, tight) to $25 (2 GB) + R2 ≈ $0–4 + Render Sandboxes ≈ $8–11 + snapshot $0.80 + Nimbus $5                                                          | **≈ $21–46**                              |
| Railway, OpenOrange | Node ≈ $15 + control plane self-hosted ≈ $5–10 or Rivet Cloud Hobby $18 (PR #62) + sandboxes ≈ $11 + Nimbus $5                                                                       | ≈ $36–50                                  |

The R2 figure on Render is a derived estimate:

- A celld node renews its lease every `CELLD_TTL_MS`/3, about 3.3 s by default ([docs](https://celld.dev/docs#feed-an-autoscaler)).
  That is about 0.78M writes a month before any application write.
- A single node uploads every Durable Object write to the bucket ([DO doc](https://github.com/denoland/celld/blob/main/docs/services/durable-objects.md)).
- R2's free tier is 1M Class A operations ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)). Railway Buckets
  charge nothing for operations.

## 3. What changes in pi-superagent for celld

No Cloudflare-feature replacement map is needed: the Workers APIs stay. These are the differences that touch this
code.

- **`src/session.ts`:**
  - It runs unchanged on celld's Durable Object model: `blockConcurrencyWhile`, `ctx.storage.sql` through
    `openDurableObjectSqliteStorage`, one alarm, `acceptWebSocket` and attachments.
  - Two celld differences matter ([DO doc](https://github.com/denoland/celld/blob/main/docs/services/durable-objects.md)):
    - A transaction and `blockConcurrencyWhile()` are limited to 30 s, and `#initialize` runs under the latter.
    - A hibernatable socket closes when the cell moves to another node. With one node, cells move only on restart,
      and the client already reconnects.
  - Lines 239–249 change: Nimbus over HTTPS, and the linux provider becomes the Railway one.
- **Single-writer semantics:** "Exactly one node serves a cell at a time", fenced by a conditional write in the bucket,
  and acknowledged writes survive a kill (RPO 0)
  ([guarantees](https://github.com/denoland/celld/blob/main/docs/guarantees.md)). The `Session` object keeps the
  single-writer model it has on Cloudflare.
- **Restart behaviour:**
  - SIGTERM hands cells off and proves their data durable ([docs](https://celld.dev/docs#shut-down-and-roll-out-a-node)).
  - The next activation reruns the constructor: `#initialize` arms the fallback alarm and `harness.resume()` continues
    the work (`src/session.ts:232-375`).
  - A `setAlarm()` is acknowledged only once a durable wake entry exists
    ([docs](https://celld.dev/docs#alarms)), so the heartbeat survives a crash.
- **`src/session-index.ts`:** unchanged. One named object, `SessionIndex`, with SQL.
- **`src/sandbox/linux.ts`:**
  - The `LinuxSandbox` class keeps its alarm and `LinuxSandboxCore`.
  - Its `@cloudflare/computer` adapter is replaced by the Railway one in the hybrid step.
- **Origin and auth:**
  - `src/auth.ts:213-219` compares `Origin` with `new URL(request.url).origin`. Behind Railway's TLS proxy, celld builds
    `request.url` from `Host` unless `CELLD_TRUST_FORWARDED_HEADERS=1`
    ([security](https://github.com/denoland/celld/blob/main/docs/security.md#set-the-forwarded-header-policy)).
  - Set it, or the browser's cookie-authenticated WebSocket is refused as cross-origin. Inferred from the code, not
    yet run.
- **Deploys:**
  - `celld deploy` uploads the bundle to the bucket, and running nodes adopt it in place within 30 s
    ([docs](https://celld.dev/docs#deploy-an-application)).
  - The Railway service is the stock image plus env vars, and app releases never rebuild it.
  - The deploy check in `.github/workflows/deploy.yml` (session list version, socket snapshot) keeps working
    unchanged against the new URL.

## 4. Migration plan

Production stays on Cloudflare until step 8. Steps 1–3 are the hybrid; each is shippable and reversible on its own.
`.github/workflows/` changes only by a person (`AGENTS.md`), so steps that need workflow edits say what to change.

**Step 0: celld spike (throwaway branch, go/no-go).**

- Files: a local `wrangler.celld.jsonc` derived from `env.verify`, with these changes:
  - `migrations` instead of `exports`;
  - no `containers` or `services`;
  - `assets.directory: "app/dist"`;
  - vars from `.dev.vars`.
- Run `pnpm app:build` and `celld dev wrangler.celld.jsonc` ([docs](https://celld.dev/docs#develop-an-application-locally)).
- Verify:
  - the bundle loads, which tests the partial `node:*` surface (pi-durable, chord, pi-ai, yaml, `@platformatic/vfs`);
  - `GET /api/sessions` answers;
  - the socket at `/api/sessions/repo` sends `session.snapshot`;
  - a chat turn completes;
  - after `Ctrl-C` and a restart, the transcript is still there and an armed alarm fires.
- Measure turn latency with `CELLD_DURABILITY=bucket` against a real Railway Bucket, so the ~90 ms per write cost
  is known.
- If the bundle does not load, the fallback order is OpenOrange (PR #62), then workerd.

**Step 1: Railway Sandboxes provider (PR).**

- Files: new `src/sandbox/railway.ts`.
  - It implements `LinuxWorkspace` (exec, readFile, writeFile, mkdir, lstat) over Railway's HTTP API, with `execHttp`
    for commands and `files.*` for files ([docs](https://docs.railway.com/sandboxes)).
  - `execHttp` cuts each stream at 16,000 bytes, so long output goes to a file that is read back.
  - Clone and push run as commands with `GH_TOKEN`.
  - The `LinuxHost` adapter maps `stopContainer` to `checkpoint(<sandbox id>)` then destroy, and the next exec to
    `Sandbox.create(<checkpoint>)`.
- Further files:
  - new `sandbox/railway-template.ts`: the Dockerfile's apt, gh, mise, agent-browser and Exact steps as template steps;
  - `src/sandbox/linux.ts`: pick the adapter by a `LINUX_SANDBOX_BACKEND` var;
  - `src/session.ts:249`;
  - `.dev.vars.example`: `RAILWAY_API_TOKEN`, `RAILWAY_ENVIRONMENT_ID`;
  - tests in `test/linux-sandbox.test.ts` with a fake HTTP server.
- Verify:
  - `pnpm lint`, `pnpm test`, `pnpm check`;
  - then `pnpm deploy:verify` with the Railway backend and one work item on `0x7067/pi-superagent-local`: clone,
    `mise install`, a build, a screenshot with chromium, a push and a draft PR;
  - wait more than 10 minutes and run another command: the files are back from the checkpoint.

**Step 2: switch production's linux backend (PR).**

- Files: `wrangler.jsonc` vars (`LINUX_SANDBOX_BACKEND: "railway"`) and the secrets.
- Before merging, let open linux work items finish. Their workspaces live in the old `LinuxSandbox` storage and do not
  move.
- Verify: the deploy workflow's own check, then one real work item end to end.
- Rollback: set the var back. `containers` is still configured.

**Step 3: remove Cloudflare Containers (PR).**

- Files:
  - `wrangler.jsonc`: drop both `containers` entries;
  - `package.json`: drop `@cloudflare/computer`;
  - `src/index.ts:12`: drop the `WorkspaceProxy` export;
  - `src/sandbox/linux.ts`: drop the computer adapter;
  - `sandbox/Dockerfile`: drop the `computerd` stage, FUSE packages, `ENTRYPOINT` and `COMPUTER_VAR_*`; keep it as
    the reference for the template;
  - `test/sandbox-image.test.ts`: point the `EXACT_COMMIT` check at the template.
- `LinuxSandbox` stays in the separate sandbox Worker (no class migration); provider changes deploy through that
  Worker and `wrangler.sandboxes.jsonc`, independently from the agent.
- A person removes `scripts/pin-sandbox-image.mjs` from `deploy.yml`.
- Verify: `pnpm check` (the dry-run deploy) and a work item on verify.

**Step 4: portability fixes for celld (PR, still deployed to Cloudflare).**

- Files:
  - `src/index.ts:101` and `src/session.ts:266`: version from `env.VERSION?.tag ?? env.VERSION_TAG`;
  - sandbox integration: implement the authenticated remote adapter/client described above before an off-Cloudflare
    agent can use Nimbus; retain local `Nimbus.fromEnv` and bindings on Cloudflare;
  - new `scripts/celld-config.mjs`: generates `wrangler.celld.json` from `wrangler.jsonc`, with these changes:
    - migrations for the agent's `Session` and `SessionIndex` instead of their `exports`;
    - a separate sandbox strategy: keep the Cloudflare sandbox Worker behind the authenticated adapter above, or
      deploy a replacement provider independently. Do not generate a `LinuxSandbox` migration in the agent: that
      class belongs to `wrangler.sandboxes.jsonc`, not the agent's entrypoint;
    - `assets.directory`;
    - no `services`, `version_metadata`, `observability` or `env`;
    - `vars` plus secrets and `VERSION_TAG` read from the environment.
  - `.gitignore`.
- Verify: tests as usual, and `celld dev wrangler.celld.json` locally.

**Step 5: Railway infrastructure (no app code).**

- Create a project with:
  - one Railway Bucket;
  - one service from `ghcr.io/denoland/celld:v0.6.3`.
- Service variables:
  - `CELLD_BUCKET`, `S3_ENDPOINT`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` (bucket variable
    references, [buckets](https://docs.railway.com/storage-buckets#railway-provided-variables));
  - `CELLD_ADDR=0.0.0.0:$PORT`, `CELLD_TRUST_FORWARDED_HEADERS=1`, `CELLD_OTEL=1`.
- Service settings:
  - restart policy Always;
  - draining 60 s;
  - healthcheck `/.well-known/celld/health`.
- A `verify` environment, or the prefix `s3://<bucket>/verify` on a second service.
- Verify: `celld diagnose` prints `ok bucket conditional write` against the Railway Bucket
  ([guarantees](https://github.com/denoland/celld/blob/main/docs/guarantees.md#the-storage-test)). This is the one
  check that Railway passes Tigris's conditional writes through.

**Step 6: verify environment on celld.**

- `celld deploy` the generated verify config.
- Run the same checks as `deploy.yml` against the Railway URL:
  - the session list returns `version`;
  - the socket sends `session.snapshot`.
- Then exercise:
  - a signed GitHub delivery to `/api/github/webhook` from the test repository;
  - a Slack event;
  - one work item end to end, with Nimbus over HTTPS for a subagent;
  - a Railway redeploy in the middle of a turn: the turn resumes from the alarm.

**Step 7: the data question.** Recommendation: **start fresh, after draining.**

- What is on Cloudflare:
  - `Session` (one object per repository, `repoSessionName`) holds the pi-durable transcript, work items and schedules
    in its SQLite storage;
  - `SessionIndex` holds one row;
  - `LinuxSandbox` workspaces are gone after step 2.
- celld has no import from Cloudflare. OpenOrange's `orange migrate` exists only for OpenOrange
  ([migrate.mdx](https://github.com/rivet-dev/open-orange/blob/main/docs/migrate.mdx)).
- Before cutover:
  - close or finish open work items and proposals;
  - remove scheduled instructions;
  - leave the Cloudflare Worker deployed and reachable through Access for about 30 days as a read-only history.
- If the history must carry over:
  - one PR adds an admin-token-only export route on Cloudflare that dumps the `Session` and `SessionIndex` SQL tables
    (excluding `_cf_*`);
  - it adds a matching import route that writes them before `Harness.open`.
  - Both routes run the same `openDurableObjectSqliteStorage`, so a table copy is schema-agnostic. Whether a copied
    pi-durable store reopens cleanly is UNVERIFIED.

**Step 8: cutover.**

- Hostname:
  - a custom hostname on a Cloudflare zone, proxied to the Railway service;
  - an Access application on it, with the same bypass for `/api/github/webhook` and `/api/slack/events` as today;
  - `ACCESS_AUD` set to the new application's tag.
- Update the GitHub webhook URL and the Slack Events URL.
- A person edits `deploy.yml`:
  - replace `wrangler deploy` with `node scripts/celld-config.mjs && celld deploy`, with esbuild and the bucket
    credentials;
  - keep the version check, aimed at the new URL;
  - rollback stops using `wrangler deployments` and instead redeploys the previous commit's bundle.
- Verify: the workflow's check passes, and a real issue mention produces a draft PR.
- Rollback: point the webhook and Slack URLs back to the Cloudflare Worker, which is still deployed.

**Step 9: cleanup after 30 days.**

- Delete the Cloudflare `pi-superagent` Worker and its Durable Objects.
- Keep `pi-superagent-nimbus` on Workers Paid, or replace the nimbus kind with a small linux sandbox and close the
  Cloudflare account's Workers plan.
- `wrangler` and `@cloudflare/vitest-plugin` stay as dev dependencies, because the test suite runs in workerd.

## 5. Open questions and UNVERIFIED claims

**Open questions for the owner:**

- **Domain:** is there an active Cloudflare zone for the new hostname? Access cannot protect a `*.up.railway.app`
  name, and the current app uses `*.workers.dev`.
- **History:** carry over the main conversation's history (the export/import PR), or start fresh?
- **Nimbus:** keep it on Workers Paid, or drop it for small linux sandboxes?
- **Memory:** the Rust/Exact builds need more than Railway Hobby's 8 GB sandbox ceiling. Are they worth Railway Pro
  ($20/mo)?

**UNVERIFIED claims:**

- **celld compatibility:**
  - that pi-durable, chord, pi-ai, yaml and `@platformatic/vfs` load under celld's partial `node:*` (step 0);
  - celld's single-node write latency for this app's commit pattern;
  - celld's memory use for this app;
  - whether `celld deploy` takes a config file path (`celld dev` does);
  - whether celld accepts JSON-valued `vars`.
- **Platforms:**
  - that Railway Buckets pass conditional writes through to Tigris (`celld diagnose` decides);
  - Render's automatic restart policy;
  - Railway's Postgres price.
- **Railway Sandboxes:**
  - time to create from a checkpoint or template;
  - checkpoint storage price;
  - disk size per sandbox;
  - whether the Exact/Rust image fits.
- **Render Sandboxes:**
  - resume latency;
  - the import API for custom images (not in the public SDK reference);
  - snapshot default lifetime;
  - cost of a suspended sandbox beyond snapshot storage;
  - whether the exec stream works from a Worker or celld runtime.
- **Other providers:** cold-start times for Daytona, Modal, Vercel and Fly; PR #62 rates were not re-fetched today.
- **Auth:** that `CELLD_TRUST_FORWARDED_HEADERS=1` is enough for `src/auth.ts`'s same-origin check behind Railway's
  proxy.
- **Nimbus:** that `pi-superagent-nimbus` is reachable on a public `workers.dev` URL with its JWT check.
- **Estimates:** all monthly totals are estimates from list prices under the stated load. The celld node's
  0.5 GB / 0.1 vCPU is a guess to be replaced by a measurement in step 6.
