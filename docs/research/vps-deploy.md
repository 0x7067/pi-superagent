# Running pi-superagent on one VPS

Research date: 2026-11-24, on `main` `4534190`. Pinned: wrangler 4.159.0, miniflare 5.20261109.0-beta, workerd
1.20261109.1, `@nimbus-sh/worker` 0.26.0. The question: what a person needs to run their own copy on a single Linux
VPS, without a Cloudflare account. Anything marked **UNVERIFIED** was not run. It builds on, and corrects where the
code has moved since, [openorange-sandboxes.md](openorange-sandboxes.md),
[nimbus-on-openorange.md](nimbus-on-openorange.md), [railway-render-pivot.md](railway-render-pivot.md) and
[sign-in-without-access.md](sign-in-without-access.md).

## Bottom line

- **It runs today, with no code change, as one `wrangler dev` process serving the production build of both
  Workers.** On a clean Ubuntu machine with no `/dev/kvm` and no Cloudflare credentials, a real model turn ran `bash`
  on the workspace's computer, Python came from a locally seeded runtime, `git clone` left through the computer's
  egress, the web app signed in, and a restart kept the workspace, its files and the conversation (Proof, below).
- **No KVM, gVisor or second sandbox service is needed.** The earlier notes assumed the computer needs a Linux
  sandbox. It does not any more: the computer is Nimbus, which runs inside workerd through Worker Loader
  (`src/sandbox/nimbus.ts`, `src/sandboxes.ts`), and workerd supports Worker Loader locally.
- **Three things stand between that and a deployment someone else can follow:**
  1. **Nimbus's runtimes.** Production reads them from a private R2 bucket (`nimbus-runtime-cache-public`, r2.dev
     access off). A VPS must seed its local bucket. The npm packages `@nimbus-sh/runtime-cpython`, `-clang` and
     `-ruby` hold the bytes; a 60-line script (below) seeds them in under a minute and prints the catalog pin.
  2. **Values baked for this deployment.** `ACCESS_*`, `GITHUB_REPO`, the runtime catalog pin, and the web app's
     backend origin (`AGENT_URL`, compiled into the app's network allow-list, so the app only talks to the host it was
     built for).
  3. **The browser.** It did not start in either test machine (Browser, below). Everything else works without it;
     the browser is the one piece still unproven on a VPS.
- **Sign-in:** without Access, a person pastes `ADMIN_TOKEN` into the app's "use a device token" field. That is one
  shared secret, acceptable for one operator. Device tokens (`/api/tokens`) can only be minted by an Access sign-in, so
  a VPS has none. For more than one person, see Decisions.
- **It is a dev server in production.** `wrangler dev` and Miniflare are developer tools (Miniflare 5 is a beta), run
  every Durable Object in one workerd process, and expose `/cdn-cgi/local/*`. workerd itself is offered "as an
  application server, to self-host", but "is not a hardened sandbox"
  ([workerd README](https://github.com/cloudflare/workerd)): code the model writes runs in Worker Loader isolates in
  that one process, so the VPS should hold nothing but this deployment.

## The runtime: `wrangler dev` over the built output

Five ways to host the two built Workers were compared from the pinned sources and the docs:

| Option                               | Verdict                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler dev -c agent -c sandboxes` | **Chosen.** One Miniflare holds both Workers, so `script_name` Durable Object bindings are direct in-process bindings (miniflare `durableObjectNamespace { serviceName: "core:user:<script_name>" }`). SQLite Durable Objects, R2, Worker Loader, assets and containers all work; `--persist-to` keeps state on disk. Run and proven below. |
| `vite preview`                       | Works, but two processes joined through the file-based dev registry, as `pnpm dev` is.                                                                                                                                                                                                                                                      |
| Miniflare from a Node script         | Same engine without the CLI; the image build is then ours. A fallback if `wrangler dev` misbehaves over long uptimes.                                                                                                                                                                                                                       |
| `workerd serve` with a capnp config  | Everything written by hand; its Wrangler-config mode refuses `worker_loaders`, `containers`, `ai` and `version_metadata` ([workerd README](https://github.com/cloudflare/workerd)); `localDisk` storage is marked experimental (`workerd.capnp`).                                                                                           |
| [celld](https://celld.dev)           | Refuses our `exports`, `ai`, `version_metadata`, `limits` and `observability` keys and our `containers` `images`/`scheduling_policy`, needs an S3 bucket even on one node, and does not document `script_name` across two Workers ([compat](https://celld.dev/docs/cloudflare-compat), [limitations](https://celld.dev/docs/limitations)).  |

The agent must be the first `-c`: the first Worker takes the HTTP traffic, and its persist path, address and port
win. `--local` is required, because the `ai` binding counts as remote and would otherwise start a remote proxy that
needs a Cloudflare login. Set `WRANGLER_SEND_METRICS=false` (wrangler reports usage to Cloudflare by default) and
`CLOUDFLARE_CF_FETCH_ENABLED=false` (it otherwise fetches `workers.cloudflare.com/cf.json`).

## Every binding on a VPS

| Binding or feature                                                      | Used for                                               | On the VPS                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SQLite Durable Objects (`Session`, `SessionIndex`, Nimbus, browser)     | All state                                              | Works; files under `--persist-to`/`v3/do`. Back that directory up while stopped, or snapshot the disk. Proven across a restart.                                                                                                                              |
| `script_name` bindings between the Workers                              | The agent reaching the sandboxes, and the egress back  | Works, in one process.                                                                                                                                                                                                                                       |
| `worker_loaders` (`LOADER`)                                             | Nimbus's sandboxes, and bot extensions                 | Works. Proven: `bash`, Python, files and `git clone` ran.                                                                                                                                                                                                    |
| R2 `NIMBUS_RUNTIME_CACHE`                                               | Python, clang and Ruby runtimes                        | Local bucket, **must be seeded** (below). An unseeded bucket makes every install fail: Nimbus falls back to the bundled Python only when the read throws, not when the key is missing (`@nimbus-sh/worker` `runtime/runtime-catalog.js`).                    |
| R2 `NPM_TARBALL_CACHE`, `NPM_PACKUMENT_CACHE`                           | npm caches                                             | Local and empty is fine: misses go to the registry.                                                                                                                                                                                                          |
| Egress (`src/sandbox/egress.ts`)                                        | Every request a sandbox makes, signed per workspace    | Works. Proven: `git clone https://github.com/octocat/Hello-World` from the computer. A clone of a private repository is signed only when the workspace has a GitHub connection; `GITHUB_TOKEN` alone does not sign it (`signatureFor`, `src/connectors.ts`). |
| `containers` (`BrowserComputer`)                                        | The workspace's browser                                | **Not working yet** (Browser, below).                                                                                                                                                                                                                        |
| Assets with SPA fallback                                                | The web app                                            | Works; the app must be built for the VPS's own origin.                                                                                                                                                                                                       |
| `ai` (Workers AI)                                                       | Voice transcription only (`src/session/prompt.ts:200`) | Remote only; under `--local` its calls fail. Voice messages are not transcribed. Nothing else uses it.                                                                                                                                                       |
| Email routing (`EMAIL_DOMAIN`)                                          | The workspace's address                                | Off. Miniflare accepts mail only as an HTTP POST to `/cdn-cgi/local/email`; there is no SMTP listener.                                                                                                                                                       |
| `version_metadata`                                                      | `deployed_version`, `pnpm status`, the deploy's check  | A random id with an empty tag: the bot cannot say which commit it runs.                                                                                                                                                                                      |
| Cloudflare Access (`src/auth.ts`)                                       | Sign-in                                                | Off when `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` are empty: the admin token works, device tokens cannot be minted.                                                                                                                                                 |
| Alarms, WebSockets                                                      | Routines, supervision, the app's socket                | Work (the socket is proven by every chat above). **UNVERIFIED:** an alarm due while the process is down fires after the restart.                                                                                                                             |
| `observability`, `pnpm logs`, `deploy.yml`, `deploy:watch`              | Logs and delivery                                      | None. Logs are the process's stdout (journald under systemd). Upgrades are by hand.                                                                                                                                                                          |
| Slack, triggers, OAuth callback (`/api/hooks`), shared pages (`/api/p`) | Inbound from the internet                              | Need a public HTTPS hostname in front; nothing else changes.                                                                                                                                                                                                 |

## Tied to this deployment

A second operator changes these, and today has to edit files to do it:

- `wrangler.jsonc` `vars`: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (this account's Access application), `GITHUB_REPO`
  (`0x7067/pi-superagent`; empty serves no repository and opens on _Your workspaces_).
- `wrangler.sandboxes.jsonc` `vars`: `NIMBUS_RUNTIME_CATALOG_SHA256`, the pin of this account's catalog. A seeded VPS
  bucket has its own pin (with the three npm runtimes above it is
  `18691b1e73b4a70e1091963f8fa65e504583507150f68792ea6b4bbbe0d14878`, the same on both test machines, since the
  catalog is built deterministically).
- `package.json` `deploy`, `scripts/assert-deploy-target.mjs`, `.github/workflows/{ci,deploy}.yml`: the
  `pedroguimaraes.workers.dev` hostname.
- The web app's `AGENT_URL`. The build compiles it into the app's allow-list (`net.fetch http://localhost:8787` in the
  built `app-*.js`), so CI's `app-dist` artifact, built for production, does not work on another host. Building it
  takes Rust and Exact's toolchain: **11 minutes** on 4 cores, most of it the one-time toolchain.
- `.dev.vars.example`: `OAUTH_CLIENT_DOCUMENT` points at production's client document; a VPS names its own
  (`https://<host>/api/hooks/oauth/client.json`) or `off`.

## Host requirements

Measured on the 4-core, 8 GB test machine:

- **CPU and memory:** 4 vCPU and 8 GB is enough. workerd held 485 MB after a restart with one workspace. Building the
  web app is the heaviest step; build it elsewhere if the VPS is small.
- **Disk:** the state was 205 MB after a few turns; the browser image is 1.5 GB, and Docker kept 5 GB of images and
  4.3 GB of build cache. Plan for 40 GB.
- **No KVM.** Docker, for the browser only. The browser's sidecar (`cloudflare/proxy-everything`) needs policy routing
  and TPROXY in the kernel: a stock Ubuntu or Debian kernel has them; the first test machine's microVM kernel
  (6.12.111) did not, and the sidecar exited with `RTNETLINK answers: Not supported`.
- Node 24, pnpm 11, and the repository's `pnpm install`; Bun and Rust only to build the web app.
- **In front:** a reverse proxy for TLS (Caddy), which must refuse `/cdn-cgi/*` from outside: `wrangler dev` serves
  `/cdn-cgi/local/{scheduled,email,explorer,platform-proxy}` to anyone who reaches it. Bind wrangler to `127.0.0.1`.
- **Upgrades:** stop, pull, build, start. The sandboxes and the agent restart together, so an upgrade interrupts a
  running command on the computer; pi-durable's checkpoints resume the conversation's tasks. There is no rollback
  beyond checking out the previous commit and keeping a copy of the state directory.

## Proof

Two bb-boxes, Ubuntu 24.04, 4 cores, 8 GB: `lucky-canyon` (a microVM, kernel 6.12.111, no `/dev/kvm`) and
`fair-ember` (a container with its own Docker on a stock Ubuntu kernel 7.0). Neither had Cloudflare credentials. The
repository was `git archive origin/main`, so nothing came from a working tree. `.dev.vars` held
`OPENROUTER_API_KEY`, `ADMIN_TOKEN`, `PERSON_TOKEN_SECRET`, `SECRETS_KEY` and `GITHUB_TOKEN`.

The steps, which ran unattended in 71 seconds on `fair-ember` (the web app's build excluded):

```sh
pnpm install --frozen-lockfile
pnpm add -D @nimbus-sh/runtime-clang@8.0.1 @nimbus-sh/runtime-ruby@3.3.4   # cpython is already a devDependency
PIN=$(node seed-nimbus-runtimes.mjs "$HOME/state" wrangler.sandboxes.jsonc)  # the script below
AGENT_URL=http://localhost:8787 pnpm app:build     # 11 min; or copy app/dist built for this origin
pnpm exec vite build -c vite.sandboxes.config.ts && pnpm exec vite build
# then, in the built configs: ACCESS_TEAM_DOMAIN="", ACCESS_AUD="", GITHUB_REPO="" in dist/pi_superagent/wrangler.json,
# and NIMBUS_RUNTIME_CATALOG_SHA256=$PIN in dist-sandboxes/pi_superagent_sandboxes/wrangler.json
WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false \
  node_modules/.bin/wrangler dev -c dist/pi_superagent/wrangler.json \
  -c dist-sandboxes/pi_superagent_sandboxes/wrangler.json \
  --local --ip 127.0.0.1 --port 8787 --persist-to "$HOME/state" --env-file .dev.vars \
  --show-interactive-dev-session=false
```

The first start builds the browser image (about four minutes); later starts take seconds.

What came back, driven with `scripts/live-chat.mjs` against a workspace made with `POST /api/workspaces`:

- `GET /api/sessions` answered 200 with the admin token and 401 without; `GET /` served the app.
- The computer, asked to run `printf ready > notes.txt && cat notes.txt && python3 -c 'print(6*7)' && git clone -q
  https://github.com/octocat/Hello-World hw && ls hw`, answered `ready42` / `README`. On `lucky-canyon` the same
  workspace check printed `42` and `git version 2.44.0 (isomorphic-git/cf-git)`.
- After the process was stopped and started again on the same `--persist-to`, `GET /api/workspaces` still listed the
  workspace, `cat notes.txt && ls hw` printed `readyREADME` without anything written first, and the bot quoted the
  first message of the conversation word for word.
- In headless Chromium, `http://localhost:8787/` showed _Sign in to pi-superagent … Or use a device token_; pasting
  `ADMIN_TOKEN` and pressing Save led to _Welcome — Choose the name others in this session see you as_.
- A clone of the private `0x7067/pi-superagent-local` failed with `could not read Username`, as it should in a
  workspace with no GitHub connection: the request reached GitHub unsigned.

The runtime seed script (`seed-nimbus-runtimes.mjs`, run from the repository):

```js
// node seed-nimbus-runtimes.mjs <persist-dir> <wrangler-config> [package...]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const [persist, config, ...given] = process.argv.slice(2);
const packages = given.length
  ? given
  : ["@nimbus-sh/runtime-cpython", "@nimbus-sh/runtime-clang", "@nimbus-sh/runtime-ruby"];
const BUCKET = "nimbus-runtime-cache-public";
const require = createRequire(join(process.cwd(), "package.json"));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const put = (key, file, type) =>
  execFileSync("node_modules/.bin/wrangler", [
    "r2",
    "object",
    "put",
    `${BUCKET}/${key}`,
    "--file",
    file,
    "--local",
    "--persist-to",
    persist,
    "-c",
    config,
    ...(type ? ["--content-type", type] : []),
  ]);

const runtimes = {};
for (const pkg of packages) {
  const manifestPath = require.resolve(`${pkg}/manifest.json`);
  const bytes = readFileSync(manifestPath);
  const { name, version, license, files } = JSON.parse(bytes.toString("utf8"));
  const manifest = `manifests/${name}-${version}.json`;
  for (const { content } of files) put(content, join(dirname(manifestPath), content));
  put(manifest, manifestPath, "application/json");
  runtimes[name] = {
    default: version,
    versions: {
      [version]: {
        manifest,
        manifest_sha256: sha256(bytes),
        license,
        size_bytes: files.reduce((total, file) => total + file.size, 0),
      },
    },
  };
}
const catalog = JSON.stringify({ version: 1, runtimes });
const pin = sha256(catalog);
const file = join(mkdtempSync(join(tmpdir(), "catalog-")), "catalog.json");
writeFileSync(file, catalog);
put(`catalog/sha256/${pin}.json`, file, "application/json");
console.log(pin);
```

It uses the catalog shape `vite.sandboxes.config.ts` already builds for the bundled Python fallback. Production's
catalog also has Pyodide's `python` 0.29.4, which is not on npm; the agent's profile preinstalls `python`, which the
cpython runtime answered as `python3`.

## Browser

The browser did not start on either machine; every `browser_*` call answered `exec() cannot be called on a container
that is not running`.

- On `lucky-canyon`, the sidecar exited with `RTNETLINK answers: Not supported`: its kernel has no policy routing
  (`ip rule add fwmark 1 lookup 100` failed) and no TPROXY. That is the machine, not the design; a stock kernel has
  both.
- On `fair-ember`, all three rules succeed, the sidecar starts and logs `Ingress listener accepting CONNECT on
  0.0.0.0:39001`, its ingress and the egress port it calls back on are both reachable, and the image is built. Yet
  workerd never asks Docker to create the browser's own container: `BrowserComputer`'s start ends in workerd with `kj/timer.c++:30: overloaded:
  operation timed out`. This machine's Docker runs inside a container, which a VPS's does not, so the cause may again
  be the machine. **UNVERIFIED** either way.
- `docs/operations.md` describes the browser locally only on rootless Docker. Whether rootful Docker on a VPS works
  is **UNVERIFIED**.

The next step is one run on a real VM with a stock kernel (a Hetzner CX or any KVM guest), rootful Docker first and
rootless second, with `--log-level debug` and `docker events` open. If it still times out, read miniflare's container
start (`miniflare/dist/src/index.js`, around its `containerEngine` handling) for what it waits on after the sidecar.
Until then a VPS runs without the browser: `browser_*` calls fail with that error, and the bots can still fetch pages
over HTTP from the computer.

## Tasks, in order, for one pull request

1. **Seed script**: `scripts/vps-seed-runtimes.mjs` as above, and `@nimbus-sh/runtime-clang` and `-ruby` as
   devDependencies beside `-cpython`.
2. **A self-hosted target without edited files**: a `selfhost` environment in both Wrangler configs (no `ai`, no
   remote R2, empty `ACCESS_*` and `EMAIL_DOMAIN`), reading `GITHUB_REPO` and `NIMBUS_RUNTIME_CATALOG_SHA256` from
   `.dev.vars` rather than the config, and `pnpm selfhost:build` / `pnpm selfhost:start` wrapping the commands above
   (`WRANGLER_SEND_METRICS=false`, `--local`, `--persist-to`).
3. **The web app for any host**: let the web build talk to its own origin when `AGENT_URL` is unset or `same-origin`,
   so one CI artifact serves every host and a VPS never builds Rust. Until then, `AGENT_URL=https://<host>
   pnpm app:build`. This touches Exact's network allow-list and needs a look at how Exact derives it.
4. **Operations**: a _Self-host_ section in `docs/operations.md`: requirements, the systemd unit, the Caddyfile
   (TLS, `/cdn-cgi/*` refused), backup of the state directory, upgrade, and what is off (browser until proven,
   email, voice transcription, device tokens, the deployed version).
5. **The browser on a real VM** (Browser, above), then remove it from the "off" list.
6. **Sign-in for more than one person**, once chosen (Decisions).

Nothing here touches `.github/workflows/`, a Durable Object class or `browser/`.

## Decisions for the owner

- **The VPS itself:** provider, size, whether it has a domain. The plan assumes a KVM guest with a stock kernel, 4 vCPU,
  8 GB, 40 GB disk, and a domain for TLS and webhooks.
- **Sign-in beyond one operator:** the admin token works today for one person. For more:
  [sign-in-without-access.md](sign-in-without-access.md) recommends _Sign in with GitHub_ in the Worker (1–2 days);
  Cloudflare Tunnel + Access needs no code but a Cloudflare account and domain; Tailscale Serve suits one person on
  their own devices but leaves webhooks needing a public entry.
- **Fully self-hosted or a hybrid:** keeping the sandbox Worker on Cloudflare would bring the browser and the shared
  runtime bucket back but needs a Cloudflare account, which this plan avoids. Recommended: fully self-hosted, browser
  off until task 5 lands.
