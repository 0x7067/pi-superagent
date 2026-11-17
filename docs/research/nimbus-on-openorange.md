# Nimbus on OpenOrange: what it would take

Research date: 2026-11-17. OpenOrange release: **1.0.3** (npm `open-orange@1.0.3`, tag `v1.0.3` =
[`00bdf6a`](https://github.com/rivet-dev/open-orange/commit/00bdf6a0a5172df6a636d12de7540b4c7070ddb1), which was also
`main` that day). Nimbus: [`AshishKumar4/Nimbus@60f1c95`](https://github.com/AshishKumar4/Nimbus/commit/60f1c95fb74606bad968cf6f14e4594ae8e4c86a)
(2026-10-25), whose package versions match what `nimbus/package-lock.json` installs exactly (`@nimbus-sh/worker`
0.26.0, `fabric` 0.23.0, `core` 0.28.0, `platform` 0.15.1, `sdk` 0.22.0, `config` 0.3.3). agentOS:
[`rivet-dev/agentos@e57c6aa`](https://github.com/rivet-dev/agentos/commit/e57c6aa3bfdf929dc82b707c31876517a63e2813)
(OpenOrange 1.0.3 ships `@rivet-dev/agentos-core` 0.4.8). Link shorthands used below:

- `OO:` = `https://github.com/rivet-dev/open-orange/blob/00bdf6a0a5172df6a636d12de7540b4c7070ddb1/`
- `NB:` = `https://github.com/AshishKumar4/Nimbus/blob/60f1c95fb74606bad968cf6f14e4594ae8e4c86a/`
- `AO:` = `https://github.com/rivet-dev/agentos/blob/e57c6aa3bfdf929dc82b707c31876517a63e2813/`

Paths without a prefix are files in this repository. Anything marked **UNVERIFIED** has no primary source or run
behind it.

## Integration version

The recorded runs below tested the earlier standalone `nimbus/` deployment and its endpoint-based client. Those
runs remain historical evidence for that revision, not verification of today's integration. Current code uses
`Nimbus.fromEnv` and cross-Worker Durable Object bindings (`src/session.ts`, `src/sandboxes.ts`,
`wrangler.sandboxes.jsonc`); the standalone project is gone and the sandbox Worker's HTTP entrypoint returns 404.

## Bottom line

**Reachability is not the problem; Nimbus itself does not run on OpenOrange.** A service binding from the main Worker
to the Nimbus Worker works on OpenOrange 1.0.3 under `orange dev` and under `orange serve`, as long as both Workers run
in the same process tree with one `-c` each. Through that binding, Nimbus answered shell built-ins, file reads and
writes, `stat`, `destroy`, and `curl`. Anything that runs JavaScript in the sandbox (`node`, `bun`, `node -e`) fails,
because Nimbus loads helper isolates and resident processes as Durable Object facets whose class comes from Worker
Loader `getDurableObjectClass()`, which OpenOrange throws on. `git clone` and `npm install` fail for two other
OpenOrange gaps (no `latin1` `TextDecoder` and no HTTPS `fetch()` inside a dynamic Worker's agentOS VM).

**Recommended: replace the nimbus kind with a small Linux sandbox (option c)**, on the same backend that PR #62
already plans for the linux kind. The nimbus kind serves only chat subagents in production
(`src/subagents.ts:621-622`, `.pi/superagent.yml:10`), and `SandboxPort` (`src/sandbox/port.ts:31-53`) already hides
the backend. Once the linux provider exists on OpenOrange, routing the nimbus kind to it is **hours to a day** of our
own code, and it deletes `nimbus/` and the `NIMBUS` binding.

**Until then, keep Nimbus on Cloudflare and call it over HTTPS.** This was run from an OpenOrange Worker today:
`echo`, `node -e`, `git clone` and `git commit` all succeeded against the deployed `pi-superagent-nimbus`. It is a
change of **hours** in `src/session.ts:244-253` (drop `fetch`, use the public endpoint).

Making Nimbus run on OpenOrange would take **weeks**:

- **OpenOrange:** implementing `getDurableObjectClass()` with synchronous SQLite inside an agentOS VM is a design
  change. It is open as [issue #19](https://github.com/rivet-dev/open-orange/issues/19) with no maintainer reply.
- **Nimbus:** removing facets from Nimbus is a fork of a hobby project's process model.

Neither is ours to own cheaply.

## Feature inventory

Nimbus's runtime use of Cloudflare, from the source at `60f1c95`. The OpenOrange column cites the 1.0.3 docs and
source. The "Seen" column is what the runs below showed.

| Feature                                              | Where Nimbus uses it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | OpenOrange 1.0.3 status                                                                                                                                                                                                                                                                                                                                                                   | Seen in the run                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Worker Loader `get()` / `load()` + `getEntrypoint()` | One-shot runners and the git network facet: `LOADER.load(...)` then `getEntrypoint(undefined, { limits })` (`NB:packages/worker/src/git/network-facet.ts#L1187-L1189`); guest Workers (`NB:packages/fabric/src/bindings.ts#L531`)                                                                                                                                                                                                                                                                                                                            | **Supported**, each dynamic Worker in its own agentOS VM; `limits` "accepted and ignored" (`OO:docs/modules/worker-loader.mdx#L8-L13`, `#L105-L115`)                                                                                                                                                                                                                                      | Works: the git facet loaded and ran (it then failed on `latin1`, see below)                                                    |
| Worker Loader **`getDurableObjectClass()`**          | Resident processes: `loader.get(...).getDurableObjectClass('NimbusProcess', { limits })` (`NB:packages/fabric/src/workerd-facet-host.ts#L821-L843`); process write-log reader (`#L1090-L1104`); every helper facet (oxc/esbuild transform, build) (`NB:packages/worker/src/facets/helper-facet.ts#L40-L53`, used by `NB:packages/worker/src/facets/oxc-transform.ts#L95`); `wrangler dev` inside a sandbox (`NB:packages/worker/src/wrangler/nimbus-wrangler.ts#L580-L586`); pass-through for guest Workers (`NB:packages/fabric/src/bindings.ts#L543-L558`) | **Not supported.** Throws `NotSupportedError` (`OO:docs/modules/worker-loader.mdx#L113`, `#L226`; `OO:packages/runtime-node/src/bindings/worker-loader/loader.ts#L664-L669`). Open request: [issue #19](https://github.com/rivet-dev/open-orange/issues/19)                                                                                                                               | **First hard blocker.** `node`, `node -e`, `bun -e` all fail with it                                                           |
| Durable Object facets (`ctx.facets.get`)             | Child isolates per process and helper, the class from the bullet above (`NB:packages/worker/src/facets/helper-facet.ts#L53`)                                                                                                                                                                                                                                                                                                                                                                                                                                 | **Partial.** `get/abort/delete/clone` work, but `class` must be "a class from `ctx.exports` or a namespace", so a class from a dynamic Worker is refused (`OO:docs/modules/durable-objects.mdx#L479-L503`; `OO:packages/runtime-node/src/bindings/durable-objects/facets.ts#L104-L134`). Facets cannot set alarms, as on Cloudflare (`#L503`)                                             | Not reached separately: blocked by the row above                                                                               |
| Durable Object SQLite, **synchronous**               | `NimbusSession` and `NimbusPublicDirectory` (`nimbus/wrangler.jsonc` migrations); journals over `ctx.storage.sql` (`NB:packages/fabric/src/journal.ts#L24-L40`); the dynamic `NimbusProcess` class keeps its write log in its own facet SQLite (`NB:packages/worker/src/facets/manager.ts#L2241-L2246`)                                                                                                                                                                                                                                                      | **Supported** for host classes: SQL, KV, transactions, alarms (`OO:docs/modules/durable-objects.mdx#L8-L12`, `#L138`). Not available to a class running in an agentOS VM, because such classes are not supported at all                                                                                                                                                                   | Session DO with SQLite works: files persist across calls in one sandbox                                                        |
| DO alarms                                            | Session timers (`NB:packages/worker/src/session/nimbus-session.ts#L683`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Supported (`OO:docs/modules/durable-objects.mdx#L141`)                                                                                                                                                                                                                                                                                                                                    | Not separately tested                                                                                                          |
| R2 (three buckets)                                   | npm tarball and packument caches (`NB:packages/worker/src/npm/r2-cache.ts#L2-L12`); runtime catalog by `NIMBUS_RUNTIME_CATALOG_SHA256`                                                                                                                                                                                                                                                                                                                                                                                                                       | **Supported**, on a Rivet Actor by default or on any S3-compatible store, Cloudflare R2 included, via `ORANGE_R2_<BUCKET>_S3_*` (`OO:docs/modules/r2.mdx#L8-L12`, `#L151-L164`)                                                                                                                                                                                                           | npm resolution wrote to the cache. `nimbus install python` failed: the local bucket has no catalog (a setup step, not a gap)   |
| `caches.default`                                     | npm L2 cache (`NB:packages/worker/src/npm/r2-cache.ts#L12`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Supported (`OO:docs/modules/cache.mdx#L10-L12`)                                                                                                                                                                                                                                                                                                                                           | No error seen                                                                                                                  |
| `enable_request_signal`                              | Refuses to start without it (`NB:packages/platform/src/composition.ts#L92-L117`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Flag ignored**, and `Cloudflare.compatibilityFlags.enable_request_signal` is hard-coded `false` (`OO:src/config/profile.ts#L1-L5`, `OO:src/config/load-wrangler.ts#L555-L581`, `OO:packages/runtime-node/src/globals/cloudflare.ts#L95`). The behaviour exists anyway: the runner aborts `request.signal` when the client leaves (`OO:packages/runtime-node/src/runner.ts#L1147-L1162`) | **First blocker at startup** (Nimbus refuses to load). Worked around in the scratch copy                                       |
| `enhanced_error_serialization`                       | Also required (`NB:packages/platform/src/composition.ts#L97-L109`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Reported `true` (`OO:packages/runtime-node/src/globals/cloudflare.ts#L119`)                                                                                                                                                                                                                                                                                                               | Passed                                                                                                                         |
| `limits` (`cpu_ms: 300000`, `subrequests: 10000000`) | Required on the host Worker (`NB:README.md#L7-L9`); per-facet limits on every loader call (`NB:packages/fabric/src/facet-limits.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                         | Host: Rivet's limits apply, no Workers CPU limit (`OO:docs/operations/limits.mdx#L8-L12`). Dynamic Workers: `limits` ignored (`OO:docs/modules/worker-loader.mdx#L115`). Not refused by the config loader (`OO:src/config/load-wrangler.ts#L656-L693`)                                                                                                                                    | Accepted silently                                                                                                              |
| `alias` (`diff: "diff"`)                             | Bundler alias for jsdiff (`NB:packages/config/src/index.ts#L137-L139`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Not refused (`OO:src/config/load-wrangler.ts#L656-L693`); whether it is applied is UNVERIFIED                                                                                                                                                                                                                                                                                             | The bundle built and ran                                                                                                       |
| `placement: smart`                                   | Config only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Not refused; no effect expected (UNVERIFIED)                                                                                                                                                                                                                                                                                                                                              | Accepted silently                                                                                                              |
| Static assets (`ASSETS`, `run_worker_first`)         | Landing page and helper code staged from assets (`NB:packages/worker/src/facets/helper-facet.ts#L46-L48`)                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Supported (`OO:docs/modules/assets.mdx`)                                                                                                                                                                                                                                                                                                                                                  | The binding served Nimbus's landing page                                                                                       |
| Service binding `fetch()` from the main Worker       | `src/session.ts:244-253` passes `this.env.NIMBUS.fetch` to the SDK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **Supported between Workers of one `orange dev` / `orange serve`** (`OO:docs/modules/multi-worker.mdx#L10-L15`, `#L140`, `#L214-L226`). A missing Worker answers `503 Worker "<name>" not found` (`#L168`)                                                                                                                                                                                | Works under `orange dev` and `orange serve`. 503 when Nimbus is not in the session                                             |
| Service binding RPC and named entrypoints            | `export * from "@nimbus-sh/sdk/entrypoints"` (`nimbus/src/index.ts:4`) re-exports `SupervisorRPC`, `NimbusLoaderRPC` and others (`NB:packages/sdk/src/entrypoints.ts#L1-L15`). Nimbus uses them internally as `ctx.exports` loopback bindings handed to dynamic Workers, not from our main Worker                                                                                                                                                                                                                                                            | RPC "Partial" (28 of 33 upstream tests), named entrypoints "Partial" (`OO:docs/modules/multi-worker.mdx#L141-L142`); `ctx.exports` and `props` supported (`OO:docs/modules/fetch-events.mdx#L10`), and stubs travel into dynamic Workers by reference (`OO:docs/modules/worker-loader.mdx#L107-L108`)                                                                                     | The git facet received its `SUPERVISOR` binding and called back (it got far enough to parse git objects)                       |
| WebSockets                                           | Browser terminal and HMR use hibernatable WebSockets (`NB:packages/worker/src/session/routes.ts#L184`). The remote SDK that we use has none (no `WebSocket` in `NB:packages/sdk/src/`)                                                                                                                                                                                                                                                                                                                                                                       | Inside a Worker: supported, hibernation emulated (`OO:docs/modules/durable-objects.mdx#L148-L149`). **Through a service binding to another Worker: throws** (`OO:docs/modules/multi-worker.mdx#L145`, `#L266-L267`)                                                                                                                                                                       | Not exercised; our app sends only HTTP to Nimbus                                                                               |
| `cloudflare:sockets` `connect()`                     | WASI outbound TCP (`NB:packages/worker/src/runtime/wasi/preamble.ts#L149-L155`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Supported on the host; not through a dynamic Worker's Fetcher `globalOutbound` (`OO:docs/modules/worker-loader.mdx#L114`)                                                                                                                                                                                                                                                                 | Not exercised                                                                                                                  |
| `fetch()` **from inside a dynamic Worker** (HTTPS)   | Git network facet; npm batch facet fetches tarballs with the dynamic Worker's own `fetch` (`NB:packages/worker/src/npm/install-batch-facet.ts#L244-L247`)                                                                                                                                                                                                                                                                                                                                                                                                    | Documented as supported ("a VM with network access", `OO:docs/modules/worker-loader.mdx#L143-L144`)                                                                                                                                                                                                                                                                                       | **Broken**: plain `http://` works, `https://` fails with `HTTPParserError`. `node:https` and `tls.connect` in the same VM work |
| `TextDecoder("latin1")` inside a dynamic Worker      | Git commit-graph parser (`NB:packages/worker/src/git/pack/commit-graph.ts#L48`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | OpenOrange wraps Node's `TextDecoder` (`OO:packages/runtime-node/src/globals/encoding.ts#L48-L55`); the agentOS VM's Node (`v22.0.0`) rejects `latin1`                                                                                                                                                                                                                                    | **Broken** inside the VM; fine on the host                                                                                     |
| Dynamic Worker size and count                        | One isolate per process                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 16 MiB per module file, 64 MiB per VM, 32 running dynamic Workers, about 54 MiB each (`OO:docs/modules/worker-loader.mdx#L120-L134`)                                                                                                                                                                                                                                                      | Not reached; whether Nimbus's process bundles fit is UNVERIFIED                                                                |

`nimbus/wrangler.jsonc` itself needed **no trimming**: OpenOrange 1.0.3 accepted every key, and only warned about the
flag (`! Orange ignores compatibility_flags ["enable_request_signal"]`).

## What happened when I ran it

Setup: `npm install open-orange@1.0.3` in a scratch directory; a copy of this worktree (`rsync --exclude .git`)
with `pnpm install --frozen-lockfile` and `npm ci` in `nimbus/`. The secrets came from the main checkout's `.dev.vars`,
because this worktree has none. Nimbus's `JWT_SECRET` was set to `NIMBUS_JWT_SECRET` in `nimbus/.dev.vars`, as
`nimbus/deploy.sh` does. Node v26.13.1 on linux x64. Nothing in this worktree, Nimbus or OpenOrange was changed. Every
workaround below was made only in the scratch copy.

### 1. The two configs, as they are

```
$ orange dev --json --port 8799 -c wrangler.jsonc -c nimbus/wrangler.jsonc
{"message":"Processing wrangler.jsonc configuration:\n  - \"containers.image\" field must be defined for each container app. ...\n  - The \"paths[1]\" argument must be of type string. Received undefined\n  - Expected \"containers.scheduling_policy\" field to be one of [\"regional\",\"moon\",\"default\"] but got \"durable_object\".","type":"failure"}
There is a newer version of Wrangler available (current: 4.129.0, latest: 4.164.0). ...
```

The main Worker's config failed first; Nimbus's was never reached. Three trims to `wrangler.jsonc`, one per failure.
These are the main app's, not Nimbus's:

1. Remove `containers`: the error above. OpenOrange runs no container images (PR #62).
2. Add `assets.directory`: `{"message":"The \`assets\` property in your configuration is missing the required \`directory\` property.","type":"failure"}`.
   The Vite plugin normally fills it in; I pointed it at an empty folder.
3. Replace `exports` with `migrations`: `{"message":"Unsupported Wrangler configuration: exports","type":"failure"}`
   (refused at `OO:src/config/load-wrangler.ts#L673-L677`).

```diff
-  "containers": [ { "class_name": "LinuxSandbox", "scheduling_policy": "durable_object",
-                    "images": { "sandbox": { "dockerfile": "./sandbox/Dockerfile" } } } ],
...
-  "exports": { "Session": {...sqlite}, "LinuxSandbox": {...sqlite}, "SessionIndex": {...sqlite} },
+  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Session", "LinuxSandbox", "SessionIndex"] }],
   "assets": {
+    "directory": "./empty-assets",
```

For the end-to-end chat run only, I also set `GITHUB_REPO` to `0x7067/pi-superagent-local` and cleared
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, so that a local run could not act on the production repository. These were
safety changes, not trims that OpenOrange required.

### 2. Nimbus refuses to start

```
{"message":"Orange ignores compatibility_flags [\"enable_request_signal\"]","type":"warning"}
{"message":"fabric: this Worker runs without the enable_request_signal compatibility flag, so a process cannot see a client leave the response it is serving, and keeps that work held. Add \"enable_request_signal\" to compatibility_flags in your wrangler config; no compatibility date enables it.","type":"failure"}
```

Nimbus checks `Cloudflare.compatibilityFlags.enable_request_signal` at module scope
(`NB:packages/platform/src/composition.ts#L110-L117`), and OpenOrange always reports `false`
(`OO:packages/runtime-node/src/globals/cloudflare.ts#L95`). **Workaround (scratch only):** a module imported first in
`nimbus/src/index.ts` replaces the writable `globalThis.Cloudflare` with a copy whose flag reads `true`. OpenOrange
installs globals as writable and configurable (`OO:packages/runtime-node/src/globals/install.ts#L22-L37`). After that,
`orange dev` reported `ready`.

### 3. Calls through the `NIMBUS` binding

The probe was a third Worker, listed first so that it owned the port. It ran `nimbusSandboxes()` from
`src/sandbox/nimbus.ts` with `fetch: (i, n) => env.NIMBUS.fetch(i, n)` and the token from `issueNimbusToken`, the same
as `src/session.ts:244-253`. The command was
`orange dev -c probe-worker/wrangler.jsonc -c wrangler.jsonc(trimmed) -c nimbus/wrangler.jsonc`.

| Call                                                                | Result                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec("echo hello")`                                                | `exit 0`, `hello` (363 ms)                                                                                                                                                                                                                                                                                     |
| `write` / `readBytes` / `stat`                                      | OK: `probe\n`, `{"kind":"file","size":6,...}`                                                                                                                                                                                                                                                                  |
| `exec("git --version")`, `exec("node --version")`                   | `git version 2.44.0 (isomorphic-git/cf-git)`, `v22.23.4`                                                                                                                                                                                                                                                       |
| `exec("sleep 5; echo late", {timeoutMs: 1000})`                     | `exit 124`, `command timed out after 1000ms` (correct)                                                                                                                                                                                                                                                         |
| `exec("curl ... https://example.com")`                              | `200` (curl runs in the session DO on the host)                                                                                                                                                                                                                                                                |
| `npm --version`                                                     | `10.0.0`                                                                                                                                                                                                                                                                                                       |
| `destroy`                                                           | OK                                                                                                                                                                                                                                                                                                             |
| **`exec("node -e 'console.log(1+1)'")`**                            | **`exit 1`**: `node: esbuild transform unavailable for home/user/example-app/tailwind.config.js: transform facet unavailable: OpenOrange does not support getDurableObjectClass() on dynamic Workers yet. Keep Durable Object state in the parent Worker and call the dynamic Worker through getEntrypoint().` |
| `node /home/user/a.js`, `bun -e ...`                                | The same error                                                                                                                                                                                                                                                                                                 |
| **`exec("git clone https://github.com/octocat/Hello-World repo")`** | **`exit 1`**: `[git] clone failed: "latin1" is not a valid encoding.\n    at git-network-worker.js:3417:16`                                                                                                                                                                                                    |

**This is the first call that fails: `node`, on `getDurableObjectClass()`.** Nothing in Nimbus or OpenOrange gets
around it short of option (a) or (b).

To find the next blocker on the git path, I patched the scratch copy of `@nimbus-sh/worker`. Its two
`new TextDecoder("latin1")` (in `dist/git/pack/commit-graph.js` and `dist/git/pack/facet.generated.js`) became a
`String.fromCharCode` decoder. The clone then failed later:

```
Cloning into '/home/user/repo'... (shallow, depth=1)
fatal: unable to access 'https://github.com/octocat/Hello-World/': fetch failed
```

A standalone Worker Loader test (one dynamic Worker, default `globalOutbound`) narrowed both VM gaps down:

```json
{"http://example.com/": 200,
 "https://example.com/": "TypeError: fetch failed cause=HTTPParserError: Response does not match the HTTP/1.1 protocol (Expected HTTP/, RTSP/ or ICE/)",
 "latin1": "RangeError: \"latin1\" is not a valid encoding.",
 "icu": "72.1", "node": "v22.0.0",
 "doClass": "NotSupportedError: OpenOrange does not support getDurableObjectClass() on dynamic Workers yet. ..."}
{"httpsModule": 403, "tlsSocket": "secureConnect TLSv1.3",
 "fetch": "TypeError: fetch failed cause=HTTPParserError: Response does not match the HTTP/1.1 protocol (Expected HTTP/, RTSP/ or ICE/)"}
```

TLS works in the VM (`node:https`, `tls.connect`). The global `fetch()` speaks plain HTTP to port 443. The same
`fetch()` on the host returns 200.

The remaining calls:

- **`npm install is-odd`:** resolution ran on the host and wrote the R2 cache:
  `resolver-fanout: 2 resolved, 2 packuments fetched ... cache writes=2`. It then hung in the dynamic Worker that fetches
  tarballs, `Fetching 2 packages... (path: batch-facet)`, until `command timed out after 180000ms`. That Worker
  fetches with its own `fetch()` (`NB:packages/worker/src/npm/install-batch-facet.ts#L244-L247`), so the HTTPS
  `fetch()` bug is the likely cause. The cause is inferred, not traced.
- **`python3`:** `python3: command not found`. `nimbus install python` said
  `catalog/sha256/ff55c699….json is not in NIMBUS_RUNTIME_CACHE: NIMBUS_RUNTIME_CATALOG_SHA256 names a catalog this bucket does not hold`.
  The local R2 bucket is empty. On OpenOrange the bucket could point at the Cloudflare R2 bucket that
  `nimbus setup cloudflare` filled, through `ORANGE_R2_NIMBUS_RUNTIME_CACHE_PUBLIC_S3_*`
  (`OO:docs/modules/r2.mdx#L151-L164`). That was not tried.

### 4. The real app, end to end

`orange dev -c wrangler.jsonc(trimmed) -c nimbus/wrangler.jsonc` with the app as the primary Worker. Then
`scripts/live-chat.mjs` ran the recipe in `.claude/skills/verify-pi-superagent/features/subagents.md` against
`http://127.0.0.1:8799`:

```
[main] assistant: <call subagent_spawn {"label":"hello", ...}>
[main] toolResult: Spawned sa1 (running). Its reports and result will arrive automatically.
[sub 24] toolResult: Cloning into '/home/user/Hello-World'... (shallow, depth=1)
fatal: unable to access 'https://github.com/octocat/Hello-World/': fetch failed
[sub 24] ... curl -sS https://raw.githubusercontent.com/octocat/Hello-World/master/README → Hello World!
[main] user: [subagent sa1 · hello] done: ...
[main] assistant: The subagent couldn't use `git clone` ... It found ... exactly `Hello World!`
```

The Session DO reached Nimbus through `env.NIMBUS.fetch`, and the subagent ran commands in a Nimbus sandbox. It failed
on the same `git clone` error and worked around it with `curl`. The orange log also showed agentOS teardown noise:
`[agentOS] process 1000000 operation failed Error: termination_failed: ... VM vm-2 has no active process proc-1000000`.

### 5. Without Nimbus in the session (PR #62's 503)

```
$ orange dev -c probe-worker/wrangler.jsonc        # Nimbus not passed
GET /raw → 503  Worker "pi-superagent-nimbus" not found. Make sure it is running locally.
exec("echo hello") → NimbusRemoteError: Nimbus remote API returned non-JSON response (503)
```

This reproduces PR #62's 2026-11-15 result (orange 1.0.2) on 1.0.3. A binding only finds Workers of the same session
(`OO:docs/modules/multi-worker.mdx#L147`, `#L168`). OpenOrange's docs do not mention remote bindings to Cloudflare.

### 6. Production shape: `orange serve` and `orange deploy`

- **`orange serve`, three Workers, against a standalone Rivet Engine:** this was started the way
  `OO:tests/cli/orange-serve.test.ts#L44-L121` does it, with `RIVET_ENDPOINT=http://default:<token>@127.0.0.1:16420`.
  Through the binding: `exec echo` → `hello`, `write`/`read` → `probe\n`, `git --version`, and `destroy` were all OK.
  The cross-Worker binding works in the production runner too.
- **`orange deploy --dry-run -c wrangler.jsonc -c nimbus/wrangler.jsonc`:** it stops with
  `orange deploy supports one Worker for now. Pass a single --config and deploy each Worker on its own.` (also
  `OO:docs/modules/multi-worker.mdx#L148`, `#L156`).
- **`orange deploy --dry-run -c nimbus/wrangler.jsonc`:** it writes a Dockerfile that ends
  `CMD ["orange","serve","--config","wrangler.jsonc"]` and copies one Worker project into `/app`.

### 7. Nimbus on Cloudflare, called from OpenOrange over HTTPS

The same probe Worker, alone in `orange dev`, called
`nimbusSandboxes({ endpoint: "https://pi-superagent-nimbus.pedroguimaraes.workers.dev", token })` with no `fetch`:

| Call                                                    | Result                                               |
| ------------------------------------------------------- | ---------------------------------------------------- |
| `echo hello`                                            | `exit 0` (2.2 s, first call)                         |
| `node -e 'console.log(1+1)'`                            | `exit 0`, `2`                                        |
| `git clone https://github.com/octocat/Hello-World repo` | `exit 0`, `clone complete (17 files, 3.2KB in 1.9s)` |
| `git checkout -b … && git commit …`                     | `exit 0`, `[105eca2] probe`                          |
| `destroy`                                               | OK                                                   |

### Cleanup

All `orange` and `rivet-engine` processes were stopped. I deleted the scratch copy of the worktree (which held the
copied `.dev.vars`), its `.open-orange/` directories, the standalone Engine's data, and `/tmp/open-orange-dev-QBzJxQ`,
which a killed `orange dev` had left behind. The sandboxes on the deployed Nimbus were destroyed by the probe. This
worktree has no `.open-orange/`.

## Options

### What has to change, by owner

| #   | Change                                                                                                                                                                                                                                                                                                                                                                                                                     | Owner                                                           | Size                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------ |
| 1   | Report `enable_request_signal` (accept it in `SUPPORTED_COMPATIBILITY_FLAGS`, `OO:src/config/profile.ts#L1-L5`, and read the configured value at `OO:packages/runtime-node/src/globals/cloudflare.ts#L95`, as `request_signal_passthrough` already is at `#L197-L204`). The abort itself already happens (`OO:packages/runtime-node/src/runner.ts#L1147-L1162`). Whether the abort crosses a service binding is UNVERIFIED | OpenOrange (upstream PR)                                        | Hours to a day                 |
| 2   | `TextDecoder("latin1")` in the VM: a WHATWG `windows-1252` fallback in `OO:packages/runtime-node/src/globals/encoding.ts#L48-L55`, or full ICU in agentOS's Node                                                                                                                                                                                                                                                           | OpenOrange or agentOS (upstream PR); or Nimbus (avoid `latin1`) | Hours                          |
| 3   | HTTPS `fetch()` inside a dynamic Worker's VM. Root cause not traced: TLS works, so the bug sits in the VM's `fetch` path (OpenOrange's VM bundle or agentOS's undici). There is no conformance test for outbound HTTPS from the VM (`OO:tests/fixtures/worker-loader/worker.js` only fetches through the parent)                                                                                                           | OpenOrange / agentOS (bug report, then PR)                      | Days (UNVERIFIED until traced) |
| 4   | **`getDurableObjectClass()` plus facets whose class lives in a dynamic Worker, with synchronous `ctx.storage.sql` inside that class**                                                                                                                                                                                                                                                                                      | OpenOrange                                                      | **Weeks**; see (b)             |
| 5   | Seed the runtime catalog: point `NIMBUS_RUNTIME_CACHE` at the existing Cloudflare R2 bucket over S3, or upload the catalog into the OpenOrange bucket                                                                                                                                                                                                                                                                      | Us (config)                                                     | Hours                          |
| 6   | Run both Workers in one `orange serve -c app -c nimbus` container with a hand-written Dockerfile (the `orange deploy` image holds one Worker)                                                                                                                                                                                                                                                                              | Us                                                              | Hours to a day                 |
| 7   | Unknown blockers past #4: module size caps (16 MiB per file in the VM), about 54 MiB per dynamic Worker against "one process, one isolate", the 32-Worker cap, ignored `limits`, performance                                                                                                                                                                                                                               | Both                                                            | UNVERIFIED                     |

Reachability (the service binding) needs **no change in either project**. It needs #6 and the trims in
[the first run](#1-the-two-configs-as-they-are), which come from PR #62's own migration list.

### (a) Change Nimbus

- **What breaks:**
  - **Every JavaScript runtime.** `node`, `bun`, transforms and builds run as facets whose class comes from a
    dynamic Worker (`NB:packages/worker/src/facets/helper-facet.ts#L40-L53`).
  - **Resident processes.** `NimbusProcess` is the same kind of facet, and its filesystem write log lives in that
    facet's own synchronous SQLite (`NB:packages/worker/src/facets/manager.ts#L2241-L2246`;
    `NB:packages/fabric/src/workerd-facet-host.ts#L821-L843`, `#L1090-L1104`).
  - **`wrangler dev` inside a sandbox and guest Durable Objects** (`NB:packages/worker/src/wrangler/nimbus-wrangler.ts#L580-L586`).
- **Plain Durable Objects do not replace them.** A plain DO class must be exported by the host Worker, but these
  classes are generated or user code loaded at runtime. `getEntrypoint()` one-shots keep the isolation but lose the
  per-process durable storage that the journal depends on. Avoiding `getDurableObjectClass` means redesigning Nimbus's
  process model.
- **Whose code:** all of it is in `@nimbus-sh/fabric`, `worker`, `core` and `platform`: about 300,000 lines of
  non-generated TypeScript in `NB:packages/`. 11 source files use `getDurableObjectClass` or `facets.get`. **Our
  `nimbus/src/index.ts` cannot help.** It passes only `sandboxes`, `runtimes` and `tools` options
  (`NB:packages/config/src/sandbox.ts#L6-L21`), and there is no switch that turns facets off.
- **Owner and risk:** a fork of a project whose author calls it "a hobby/research project" (`NB:README.md#L19`).
  `@nimbus-sh/worker` had 33 npm releases between 2026-06-02 and 2026-10-26 (`npm view @nimbus-sh/worker time`), so
  a fork falls behind quickly.
- **Effort:** weeks to months. Not recommended.

### (b) Change OpenOrange

- **Where it goes:**
  - `WorkerStub.getDurableObjectClass()` at `OO:packages/runtime-node/src/bindings/worker-loader/loader.ts#L664-L669`
    has to return a class token naming the loader binding, the Worker name or code, and the export.
  - The facet host's `classTarget()` and `classByName()` (`OO:packages/runtime-node/src/bindings/durable-objects/facets.ts#L104-L134`)
    have to accept that token and persist enough to rebuild it after a restart.
  - The facet actor has to construct the class inside the agentOS VM child
    (`OO:packages/runtime-node/src/bindings/worker-loader/child.ts#L93`, booted from
    `OO:packages/runtime-node/src/bindings/worker-loader/agentos.ts#L370`) with a `ctx` whose `storage.sql` is
    **synchronous**.
- **The hard part is that last word.** Today the VM talks to the host by Cap'n Web RPC over stdio
  (`OO:docs/modules/worker-loader.mdx#L185-L188`), which is asynchronous. The facet's SQLite lives in a Rivet actor on
  the host. Nimbus's dynamic classes call `ctx.storage.sql.exec` synchronously
  (`NB:packages/worker/src/facets/manager.ts#L2245`). So OpenOrange would need one of these:
  - SQLite inside the VM, kept durable through the actor;
  - a synchronous bridge across the process boundary;
  - dynamic classes run on the host, which its security model rules out: "Dynamic Workers never run on the host"
    (`OO:docs/modules/worker-loader.mdx#L229`).
- **Upstream or fork:** an upstream PR, but only after a design agreement.
  [Issue #19](https://github.com/rivet-dev/open-orange/issues/19) (opened 2026-11-12, label `enhancement`, no comments
  on 2026-11-17) asks for exactly this and names the same synchronous-SQL problem. A fork would carry a deep change in a
  codebase that shipped 1.0.1, 1.0.2, 1.0.3 and two 1.0.4 release candidates in five days (`gh release list`).
- **Effort:**
  - Items #1 to #3: days, as upstream PRs.
  - Item #4: weeks for someone who knows OpenOrange's actor and VM internals, with blockers past it still unknown.
  - **Revised on 2026-11-17 after reading agentOS (`e57c6aa`):** the first route above already has the parts it needs.
    agentOS guests support `node:sqlite`, where `new DatabaseSync(path)` uses a file in the VM filesystem
    (`AO:docs/content/docs/javascript-compatibility.mdx#L76-L78`). A VM root can be durable
    (`AO:docs/content/docs/persistence.mdx#L9-L23`). So a dynamic class's `ctx.storage.sql` can be synchronous inside its
    own VM, with no synchronous call across the boundary. agentOS's public host functions are async only
    (`AO:docs/content/docs/host-functions.mdx#L7`); its internal sync bridge (`applySyncPromise`) is not exposed to
    embedders. What remains for #4 is the class token in `loader.ts`, accepting it in `facets.ts`, and constructing the
    class in `child.ts`. **Revised estimate for #1–#4: about one to two weeks, still UNVERIFIED.** The 32-Worker and
    64 MiB-per-VM caps against Nimbus's one-isolate-per-process model are the main unknown. Not pursued for now
    (decision of 2026-11-17).
- **Risks:** maintainers may choose a different design; performance with each facet call going through the Rivet
  gateway (`OO:docs/modules/durable-objects.mdx#L662`); agentOS "is in beta and is still undergoing security review"
  (PR #62, citing agentOS's security model).

### (c) Both, or neither

**What the nimbus kind does today:**

- Chat subagents always get it. `spawn` assigns a `SandboxAssignment` with an id and no kind
  (`src/subagents.ts:621-622`), and the harness opens `sandboxes(assignment.id, assignment.kind)` (`src/chat.ts:176-183`),
  which falls to `nimbus` (`src/session.ts:255`).
- Work items get it only when the served repository sets `sandbox: nimbus` (`src/github/config.ts:90`). Production
  sets `sandbox: linux` (`.pi/superagent.yml:10`).
- The agent's tools use five calls: `exec`, `readBytes`, `write`, `stat` and `destroy` (`src/sandbox/nimbus.ts:30-60`;
  `src/sandbox/port.ts:1-53`).

**(c1) Replace the nimbus kind with a small Linux sandbox (recommended end state)**

- **What it takes:** route both kinds to the linux provider in `src/session.ts:255`, optionally with a smaller
  resource profile, then delete `nimbus/`, the `NIMBUS` binding and `NIMBUS_JWT_SECRET`.
- **Prerequisite:** the OpenOrange linux provider from PR #62 (OpenSandbox with gVisor on the VPS), which a move to
  OpenOrange needs anyway.
- **Effort:** hours to a day on top of that provider.
- **Owner:** us.
- **Risks:**
  - Each subagent now starts a container, which costs start latency and VPS memory. Nimbus is "about a second" and
    free when idle (`NB:README.md#L21`, `#L47`).
  - Git credentials change shape. Nimbus's git reads `GIT_USERNAME` and `GIT_TOKEN`, and the container asks `gh`
    (`src/chat.ts:185-190` already passes both).
  - Fewer runtimes ported means fewer surprises: Go, Rust and `node --test` start working (`README.md:281`).

**(c2) Neither: keep Nimbus on Cloudflare and call it over HTTPS (interim)**

- **What it takes:** implement an authenticated HTTP adapter in the current Cloudflare sandbox Worker and a remote
  `SandboxPort` client in the off-Cloudflare agent. Preserve exec, files, lifecycle and keyed durable runs. The
  existing `nimbusSandboxes(nimbus)` takes a `Nimbus` instance; removing a binding or adding an endpoint variable
  does not create that API.
- **Verified historically:** run 7 below used the earlier endpoint-based integration. The adapter for the current
  code is **UNVERIFIED** and needs its own authentication, recovery and end-to-end proof before cutover.
- **Effort:** not re-estimated for the current adapter; the earlier hours estimate covered the old client switch.
- **Owner:** us.
- **Risks:**
  - It keeps a Cloudflare account and a Workers Paid plan. The $5 a month figure is PR #62's and was not re-checked.
  - It adds a public network hop.
  - The historical endpoint used `NIMBUS_JWT_SECRET`; the new adapter needs an explicit authenticated protocol and
    must not expose sandbox operations until it is verified.

**(c3) Both:** fixing items #1 to #3 upstream is cheap and worth reporting whatever we pick, but without #4 Nimbus
still cannot run JavaScript. Not a path on its own.

## UNVERIFIED claims

- Whether `request.signal` aborts in the callee when the caller of a **service binding** goes away; I checked only the
  direct HTTP path in OpenOrange's runner.
- The root cause of the HTTPS `fetch()` failure inside agentOS VMs (OpenOrange's VM bundle or agentOS's undici), and
  whether it depends on this host. The host's own `fetch` to the same URLs worked.
- That the `npm install` hang is the same HTTPS `fetch()` bug; the tarball Worker uses `fetch`, but I did not trace it.
- Whether OpenOrange applies Wrangler's `alias` and `placement` or only accepts them.
- What fails after `getDurableObjectClass()` is implemented: the 16 MiB per-file and 64 MiB per-VM caps, about
  54 MiB per dynamic Worker, and the 32-Worker cap against Nimbus's process bundles and fan-out.
- That `NIMBUS_RUNTIME_CACHE` can point at the existing Cloudflare R2 bucket through OpenOrange's S3 backend and serve
  `nimbus install python`.
- That a Rivet Cloud runner pool accepts a hand-built image running `orange serve` with two `-c`; I ran this only
  against a standalone Engine, and `orange deploy` refuses it.
- WebSocket upgrades through a service binding throw: taken from OpenOrange's docs, not exercised (our app sends none).
- The effort figures are estimates from reading the code, not measured.
