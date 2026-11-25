# Running pi-superagent on one VPS

Research date: 2026-11-24, on `main` `4534190`. Pinned: wrangler 4.159.0, miniflare 5.20261109.0-beta, workerd
1.20261109.1, `@nimbus-sh/worker` 0.26.0. The question: what a person needs to run their own copy on a single Linux
VPS, without a Cloudflare account. Anything marked **UNVERIFIED** was not run. It builds on, and corrects where the
code has moved since, [openorange-sandboxes.md](openorange-sandboxes.md),
[nimbus-on-openorange.md](nimbus-on-openorange.md), [railway-render-pivot.md](railway-render-pivot.md) and
[sign-in-without-access.md](sign-in-without-access.md).

## Bottom line

- **Every feature production has runs on one Linux machine without a Cloudflare account**, through
  `scripts/selfhost.mjs` and the files in `selfhost/` (docs/operations.md, "Self-host"). On denguinho-server
  (Ubuntu 26.04, kernel 7.0, rootless Docker 29.9), behind Caddy with a Let's Encrypt certificate, everything in
  [Every feature, self-hosted](#every-feature-self-hosted) was driven through the public HTTPS address: sign-in and
  device tokens, a model turn on the computer, the browser and its live view, a voice note, inbound mail, the running
  commit, and an upgrade that rolls back.
- **The runtime is one `wrangler dev --local` process serving the production build of both Workers.** The computer
  is Nimbus inside workerd (Worker Loader), so no KVM, gVisor or second sandbox service is needed.
- **Standard parts stand in for the platform, through seams the agent already has:** Dex and oauth2-proxy for
  Access (the agent checks Dex's ID tokens as Access's), whisper.cpp behind a small Worker bound as `AI`, an SMTP
  server handing mail to the `email()` handler, `VERSION` set to the commit served, and `selfhost.mjs upgrade` for
  the deploy's check and rollback. Nothing in `src/` changed; production behaves as before.
- **It is a dev server in production.** `wrangler dev` and Miniflare are developer tools (Miniflare 5 is a beta), run
  every Durable Object in one workerd process, and expose `/cdn-cgi/local/*`, which Caddy refuses. workerd itself is
  offered "as an application server, to self-host", but "is not a hardened sandbox"
  ([workerd README](https://github.com/cloudflare/workerd)): code the model writes runs in Worker Loader isolates in
  that one process, so the machine should hold nothing but this deployment.
- **OpenOrange is not an option yet**: Nimbus needs Worker Loader's `getDurableObjectClass()`, which OpenOrange 1.0.8
  still throws on ([open-orange#19](https://github.com/rivet-dev/open-orange/issues/19), no ETA), and it has no
  Containers for the browser.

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

| Binding or feature                                                      | Used for                                              | On the VPS                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SQLite Durable Objects (`Session`, `SessionIndex`, Nimbus, browser)     | All state                                             | Works; files under `--persist-to`/`v3/do`. Back that directory up while stopped, or snapshot the disk. Proven across a restart.                                                                                                                              |
| `script_name` bindings between the Workers                              | The agent reaching the sandboxes, and the egress back | Works, in one process.                                                                                                                                                                                                                                       |
| `worker_loaders` (`LOADER`)                                             | Nimbus's sandboxes, and bot extensions                | Works. Proven: `bash`, Python, files and `git clone` ran.                                                                                                                                                                                                    |
| R2 `NIMBUS_RUNTIME_CACHE`                                               | Python, clang and Ruby runtimes                       | Local bucket, **must be seeded** (below). An unseeded bucket makes every install fail: Nimbus falls back to the bundled Python only when the read throws, not when the key is missing (`@nimbus-sh/worker` `runtime/runtime-catalog.js`).                    |
| R2 `NPM_TARBALL_CACHE`, `NPM_PACKUMENT_CACHE`                           | npm caches                                            | Local and empty is fine: misses go to the registry.                                                                                                                                                                                                          |
| Egress (`src/sandbox/egress.ts`)                                        | Every request a sandbox makes, signed per workspace   | Works. Proven: `git clone https://github.com/octocat/Hello-World` from the computer. A clone of a private repository is signed only when the workspace has a GitHub connection; `GITHUB_TOKEN` alone does not sign it (`signatureFor`, `src/connectors.ts`). |
| `containers` (`BrowserComputer`)                                        | The workspace's browser                               | Works on **rootless** Docker (Browser, below). Proven: the bot opened a page, and its live view streamed through Caddy.                                                                                                                                      |
| Assets with SPA fallback                                                | The web app                                           | Works; the app must be built for the VPS's own origin.                                                                                                                                                                                                       |
| `ai` (Workers AI)                                                       | Voice transcription only (`src/voice.ts`)             | A service binding to `selfhost/ai.mjs`, which answers `run()` for Whisper from whisper.cpp's server. Proven: a voice note came back as its text.                                                                                                             |
| Email routing (`EMAIL_DOMAIN`)                                          | The workspace's address                               | `selfhost/smtp.mjs` receives SMTP, checks SPF, DKIM and DMARC (mailauth), and posts each message to `/cdn-cgi/local/email`, which calls `email()`. Proven: delivery, and refusals for unknown addresses and relaying.                                        |
| `version_metadata`                                                      | `deployed_version`, `/api/sessions`' `version`        | A plain var `VERSION` with the commit as its id and tag. Proven: `/api/sessions` answered the commit served.                                                                                                                                                 |
| Cloudflare Access (`src/auth.ts`)                                       | Sign-in                                               | Dex's ID token, handed on by oauth2-proxy and Caddy as `Cf-Access-Jwt-Assertion`; `ACCESS_TEAM_DOMAIN` is `<host>/dex`, whose `/cdn-cgi/access/certs` Caddy serves from Dex's keys. Proven: sign-in, identity and device tokens.                             |
| Alarms, WebSockets                                                      | Routines, supervision, the app's socket               | Work (the socket is proven by every chat above). **UNVERIFIED:** an alarm due while the process is down fires after the restart.                                                                                                                             |
| `observability`, `pnpm logs`, `deploy.yml`, `deploy:watch`              | Logs and delivery                                     | journald (`journalctl --user -u pi-superagent`), and `selfhost.mjs upgrade`: build beside the served release, switch, check it answers as its commit, go back when it does not.                                                                              |
| Slack, triggers, OAuth callback (`/api/hooks`), shared pages (`/api/p`) | Inbound from the internet                             | Need a public HTTPS hostname in front; nothing else changes.                                                                                                                                                                                                 |

## Tied to this deployment

These are this deployment's values. `selfhost.mjs` fits the built configs to the machine (`fitConfigs`), so a second
operator edits no file; the list stays as the record of what differs:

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
- **Nothing private beside it.** workerd's outbound network under `wrangler dev` allows public and private addresses
  (miniflare's `internet` service: `allow: ["public", "private", "240.0.0.0/4"]`), and the computer's egress hands
  plain HTTP and sockets to it. From a workspace's computer on denguinho-server, `curl http://192.168.1.1/` answered
  200, while `127.0.0.1:8787/cdn-cgi/local/explorer`, Dex on `127.0.0.1:5556` and `169.254.169.254` failed to
  connect. So wrangler's local tools and cloud metadata stay out of reach, but a VPS's private network or LAN does
  not, unlike production's; a firewall rule for the service's user should close it (not tried here).
- **Upgrades:** `selfhost.mjs upgrade` (Every feature, self-hosted). The sandboxes and the agent restart together, so
  an upgrade interrupts a command running on the computer; pi-durable's checkpoints resume the conversation's tasks.

## First pass (2026-11-24): the bare runtime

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

The runtime seed this pass used by hand is now `seed()` in `scripts/selfhost.mjs`, which `start` runs.

It uses the catalog shape `vite.sandboxes.config.ts` already builds for the bundled Python fallback. Production's
catalog also has Pyodide's `python` 0.29.4, which is not on npm; the agent's profile preinstalls `python`, which the
cpython runtime answered as `python3`.

## Every feature, self-hosted

2026-11-25, branch `docs/vps-deploy`. The machine: denguinho-server, Ubuntu 26.04, kernel 7.0, 20 cores, rootless
Docker 29.9 with buildx, Caddy as a user service with a Let's Encrypt certificate for
`denguinho-server.tail.denguinho.org` (reachable on the tailnet, not the internet), served at port 18443. It was set
up as docs/operations.md, "Self-host", says: `selfhost.mjs edge`, `person`, the systemd user unit, then `upgrade`.
Everything below went through `PUBLIC_URL`, the HTTPS address, unless it says otherwise.

| Feature               | What stands in                                      | Evidence                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in               | Dex, oauth2-proxy, Caddy                            | Headless Chromium opened `/`, got Dex's form, signed in as `carlos@pi.test`, and landed in a workspace's chat. `/api/identity` answered `{"username":"carlos"}`.                                                                                                                                                                                          |
| Device tokens         | The app's own, unchanged                            | `POST /api/tokens` from the signed-in page answered 200 with a token; that token alone, without the cookie, got 200 from `/api/sessions` and `/api/devices`, which listed it.                                                                                                                                                                             |
| The computer          | Nimbus in workerd, runtimes seeded locally          | A real model turn ran `echo A=$(cat notes.txt) B=$(python3 -c "print(6*7)") C=$(ruby -e "puts 7*6") … E=$(ls hw)` on the computer, after a turn that wrote `notes.txt` and cloned `octocat/Hello-World` into `hw`: `A=ready B=42 C=42 … E=README`. clang came from the seeded bucket on `nimbus install clang`, then compiled a C program that exited 42. |
| The browser           | Containers on rootless Docker                       | The bot opened `https://example.com`; the browser's own screenshot showed it.                                                                                                                                                                                                                                                                             |
| The live view         | The same, through Caddy                             | The take-over page streamed the bot's Chrome. A foreign `Origin` is still refused.                                                                                                                                                                                                                                                                        |
| Voice                 | whisper.cpp (`large-v3-turbo-q5_0`) behind `ai.mjs` | `POST /api/workspaces/<id>/voice-notes` with a 2.3 s WAV answered `{"ok":true,"text":"Please list the files in the current folder."}`.                                                                                                                                                                                                                    |
| Inbound mail          | `smtp.mjs` and wrangler's local email trigger       | Mail from `carlos@example.com` to the workspace's address (`bots-7w94qewz@pi.test`, which the bot gave) was delivered; asked, the bot gave its sender, subject and code word, sender **not verified**.                                                                                                                                                    |
| Mail refusals         | The `email()` handler's verdicts, as SMTP replies   | An unknown address got `550 Address does not exist`; another domain got `550 Relay access denied`.                                                                                                                                                                                                                                                        |
| The running version   | `VERSION`, a plain var                              | `/api/sessions` answered `"version":"a14cb47f52d9397234c6341459a9664399c92239"`, the commit served.                                                                                                                                                                                                                                                       |
| Upgrade               | `selfhost.mjs upgrade`                              | A fresh clone was built beside nothing, served under systemd, and answered as `b41141c`; later upgrades replaced it the same way.                                                                                                                                                                                                                         |
| A build that fails    | The same                                            | `659fa4b` failed to build (two copies of `pi-ai`); the upgrade exited 1 and `b41141c` kept serving, untouched.                                                                                                                                                                                                                                            |
| A release that breaks | The same                                            | `3e4736e`, a test commit whose Worker throws on every API request, built and was served, never answered as itself for 15 minutes, and the upgrade served `a14cb47` again, which answered as itself; the upgrade exited 1.                                                                                                                                 |
| Local tools           | Caddy                                               | `/cdn-cgi/*` and `/__cf_local/*` answer 404 to everyone, signed in or not.                                                                                                                                                                                                                                                                                |

Two fixes it took beyond the parts themselves:

- **The live view's 403.** wrangler's dev proxy rewrites a request header's URL when it names the incoming `Host`
  (`templates/startDevWorker/ProxyWorker.ts`), so the `Origin` of the stream's upgrade reached the Worker changed,
  and its origin check refused it. Caddy now sends wrangler its own loopback `Host`, and `--local-upstream` with
  `--upstream-protocol` gives the Worker `PUBLIC_URL` as its origin anyway.
- **The browser needs rootless Docker.** Its Chrome runs with its sandbox on, which needs user namespaces in the
  container; miniflare grants a container the privileges for them only on a rootless daemon
  (`containerPrivilegesAllowed`), and on a rootful one Chrome exits with `setuid sandbox: failed to move to new
  namespaces`. The first pass's two test machines failed earlier, on their own kernels and nested Docker.

Voice is slow on a CPU. The note above took 63 s on this machine while its load average was 23 to 32 on 20 cores;
`whisper-cli` on the same clip took 32 s with 4 threads (whisper.cpp's default) and 18 s with 12, so the server now
runs with one thread per core. On an idle 4-vCPU VPS a short note should take seconds, which is **UNVERIFIED**.

## Not verified

- **A public VPS.** The machine was on a tailnet, so Slack's events, a trigger's webhook and an OAuth callback from
  the internet, and mail on port 25 from another server, did not reach it. Each enters through a path proven here
  (`/api/hooks/*` unsigned, SMTP), but none was sent from outside.
- **A verified sender.** Mail from a domain whose DKIM and DMARC pass should reach the bots as verified; that needs a
  real domain's DNS and was not sent. The unverified case is proven.
- **Outbound mail.** Production has no `send_email` binding today, so the bots send no mail there either.
- **An alarm due while the process is down** fires after the restart.
- **The first pass's microVM and nested-Docker machines** were not retried with rootless Docker.

## Decisions for the owner

- **Carlos's machine:** provider, size and domain. The plan assumes a KVM guest with a stock kernel, 4 vCPU, 8 GB and
  40 GB of disk, a DNS name with its MX record, and port 25 open inbound.
- **Sign-in with GitHub or Google** instead of Dex's passwords is a Dex connector in `.selfhost/edge/dex.json`, with no code,
  limited to the operator's people (`orgs`, `hostedDomains`), since everyone Dex signs in is let in; the default
  stays passwords, set with `selfhost.mjs person`.
- **Merging `selfhost/` and `scripts/selfhost.mjs` into `main`** adds `mailauth` and `smtp-server` as devDependencies
  and changes nothing production runs but a transitive `undici` 7.30.1 → 7.30.2 under `pi-ai` and `pi-durable`, which
  adding `mailauth` re-resolved.
