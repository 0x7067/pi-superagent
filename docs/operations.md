# Operations

Running, deploying and configuring pi-superagent in detail. [README](../README.md) has the short version.

## Run it locally

You need Node.js 24 or newer (portless needs it), pnpm 11 and Bun 1.4.

```sh
pnpm install
cp .dev.vars.example .dev.vars                                     # fill in the secrets, once, in the main checkout
pnpm dev                                                           # prints the Worker's address
AGENT_URL=$(pnpm exec portless get pi-superagent) pnpm app:build   # the web app, built for that address
```

A worktree that treehouse or Claude Code creates copies `.dev.vars` from the main checkout (`.worktreeinclude`), so
the main checkout's copy is the one to keep current. The manifest selects only the root file; build output stays in
its own checkout. When adopting seeding in a pool that already has manually copied `.dev.vars` files, preserve those
files outside idle slots before acquiring them: Treehouse refuses to overwrite files outside its seed inventory.

`pnpm dev` runs through [portless](https://portless.sh), so the Worker keeps one address across restarts:
`http://pi-superagent.localhost:1355`, or `http://<branch>.pi-superagent.localhost:1355` in a linked git worktree,
so each worktree has its own. The first run starts portless's proxy on port 1355, with no sudo; `PORTLESS_PORT`
and `PORTLESS_HTTPS` choose another (`PORTLESS_PORT=443 PORTLESS_HTTPS=1` serves `https://…localhost` and asks for
sudo once). Browsers and curl resolve `*.localhost` names; Node on Linux does not, so before running the scripts
against that address, run `pnpm exec portless hosts sync` once (it writes `/etc/hosts`, with sudo), or give them
the `Local:` address Vite prints. `PORTLESS=0 pnpm dev --port <n>` runs the Worker directly on a port of your
choosing.

`pnpm dev` runs the agent Worker in workerd with the `verify` environment of `wrangler.jsonc`: no Cloudflare
Access and the test repository `0x7067/pi-superagent-local`. Beside it, on a port of its own, it runs the sandbox
Worker (`wrangler.sandboxes.jsonc`, `pi-superagent-sandboxes-verify`), which the agent reaches through Miniflare's dev
registry. Nimbus reads the account's shared R2 caches remotely, for the runtimes it installs, which needs Cloudflare credentials (`wrangler
login` or `CLOUDFLARE_API_TOKEN`).

### The browser's container locally

The workspace's browser runs `browser/Dockerfile` in local Docker. On Linux, rootless Docker
(`dockerd-rootless-setuptool.sh install`) runs it beside a rootful daemon; start the Worker against it with
`DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock pnpm dev`. Two settings of the rootless daemon matter when it
runs next to a rootful one:

- workerd listens for its container sidecar on the Docker bridge's gateway address and falls back to loopback when
  that address is not on the host. Give the rootless bridge a subnet no host interface uses and route host-gateway
  to the host's loopback: `{"bip": "192.168.215.1/24", "host-gateway-ips": ["10.0.2.2"]}` in
  `~/.config/docker/daemon.json` and `DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=false` on the service.
- Tailscale 1.98 and newer sets `net.ipv4.conf.all.src_valid_mark=1` on the host, every new container inherits it,
  and the sidecar's traffic is dropped ([tailscale#19796](https://github.com/tailscale/tailscale/issues/19796)).
  The sidecar starts and the sandbox never does. To clear it for rootless containers only, set
  `net.core.devconf_inherit_init_net=3` (new namespaces inherit from their creator) in `/etc/sysctl.d`, run the
  daemon inside rootlesskit's namespace (`DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false`), and after it starts
  set `src_valid_mark=0` there:
  `nsenter -U --preserve-credentials -n -t "$(cat $XDG_RUNTIME_DIR/dockerd-rootless/child_pid)" sysctl -w net.ipv4.conf.all.src_valid_mark=0`.

### The web app

The interface is one [Exact](https://github.com/expo/exact) app in `app/`: `app.contract` holds the screens and
`app.ts` the data logic, which reuses the session reducer in `src/client/`. The first `pnpm app:*` command on a
machine fetches Exact at the commit in `sandbox/EXACT_COMMIT` into `~/.cache/pi-superagent/exact/<pin>` and sets up
its toolchain (Rust and Chromium), which takes several minutes once per pin. Every checkout and worktree of the
machine then shares that install and the build in its `target/`, so a new worktree's first app test takes seconds;
while one install runs, the others wait for it. A checkout that already holds a ready `.exact/checkouts/<pin>` keeps
using it, and `EXACT_PRIVATE=1` installs one there. The CI image offers a preinstalled checkout through
`EXACT_CACHE`, used only when it matches the pin; a stale one falls back to the shared install. An explicit `EXACT`
must match, except for the old SDK exported at `/opt/exact` by the Linux sandbox image during the transition.

- `pnpm app:test` runs the app's web tests in headless Chromium. Exact starts a fresh `app/server/fixture.ts`
  process per case. `pnpm app:shot` lets Exact start that same server with the requested scenario. Both use a
  preferred checkout-local port so separate worktrees usually run at the same time. Runs sharing a fixture port take
  turns under a filesystem lock from checkout setup through teardown. If another service owns the port after the lock
  is acquired, Exact tries the next fixture port. Each feature's scenarios, commands and routes live in
  `app/server/features/`. The fixture selects a scenario and routes to the feature.
  For a focused rerun, use `pnpm app:test --case "<exact test name>"`. Repeat `--case` to run several named
  cases with their inherited settings and fixture files.
- `AGENT_URL=<origin> pnpm app:build` writes the web build to `app/dist`, which the Worker serves. An Exact app
  calls absolute addresses only, so each deployment has its own build; `pnpm run deploy` sets the address itself.
- `AGENT_URL=<origin> pnpm app:dev` runs the web app and rebuilds it on save.
- `AGENT_URL=<origin> pnpm app:agent "<operation>"` drives the built app as a coding agent does (`tree`, `tap`,
  `state`). It connects to that Worker and never starts the fixture, even if no Worker answers.
- `pnpm app:exact <verb>` runs Exact directly through the checked pin and refreshes the app's local checkout link.
- The same app builds for macOS and iOS with `AGENT_URL=<origin> pnpm app:exact mac` or `ios` on a Mac with Xcode
  27.1 or newer. A
  native build has no Cloudflare Access cookie, so it asks for a device token on first launch. Its calls reach the
  Worker through the Access bypass on `/api/sessions`, `/api/identity`, `/api/workspaces` and `/api/devices` (see Deploy), where the Worker itself
  checks the device token.

## Deploy

The agent is two Workers. `pi-superagent` (`wrangler.jsonc`) runs the sessions and serves the web app;
`pi-superagent-sandboxes` (`wrangler.sandboxes.jsonc`, `src/sandboxes.ts`) runs the sandboxes its bots use, the
Nimbus sandbox (`NimbusSession`) and the workspace's browser (`BrowserComputer`), which the agent binds by
`script_name`. They
change at different rates and need opposite things from a deploy. A session's work waits durably and outlives a
reset, so the agent takes new code at once (`code_update_strategy: immediate`): a fix reaches a busy session without
waiting for it to go idle. A sandbox's build or push would not outlive a reset, so the sandbox Worker leaves a working
object on its old code until it goes idle, for up to an hour, and deploys only when what it ships changed.

Both need the Workers Paid plan (Nimbus uses Worker Loader and facets; the browser uses Containers). Deploying
the sandbox Worker builds `browser/Dockerfile`, so Docker must be running. The sandbox Worker deploys first: the agent
binds its classes.

```sh
pnpm sandboxes:deploy                                                                            # the sandboxes
pnpm run deploy && pnpm exec wrangler secret bulk .dev.vars                                      # the agent and its web app
pnpm sandboxes:deploy                                                                            # again: retires what the agent stopped binding
```

`pnpm sandboxes:deploy` (`scripts/deploy-sandboxes.mjs`) builds the sandbox Worker and tags it with a digest of
the generated Worker modules, source maps, public assets, effective Wrangler configuration, and browser image
tag. The build minifies module output and gives dependency sources stable names in source maps. Vite's build
manifest stays out of the release digest. With `--pin`, the browser image comes from the committed `browser/`
tree and the registry. When the live Worker carries that tag and its container application exists, the deploy
skips the upload. If Wrangler cannot read the live deployment or all container pages for the generated target,
the script stops before pinning or uploading. A confirmed missing Worker or empty deployment list is a first deploy,
not a status failure.

Every push to `main` deploys through `.github/workflows/deploy.yml` once CI passes, with the repository secret
`CLOUDFLARE_API_TOKEN`: the sandbox Worker when it changed, then the agent Worker with the web app CI built for that
commit. It builds the browser image when the registry lacks the tag for the committed `browser/` tree.
`scripts/pin-sandbox-image.mjs` points the sandbox Worker deploy at the pushed image by digest. Only the image build needs Docker, so it runs
on the `denguinho-vm` virtual machine. The deploy runs in the CI image. Secrets still go up by hand.

A deploy proves itself before it stays. The workflow tags the version with its commit, then asks the new version
for the session list, which names the tag it runs (`version`), and opens the repository's session. When either
fails, it rolls back to the version that was live before and the job fails, so the agent stays reachable. The
check uses the repository secret `ADMIN_TOKEN`, the same value as the Worker's. The session takes the new code at
once, and a deploy of the agent never resets a sandbox. A rollback of the agent takes effect at once. Cloudflare refuses a
rollback across a Durable Object class change, and a rollback leaves the sandbox Worker and its image as they were.

`pnpm deploy:watch [commit]` (default `origin/main`) follows a commit there: it waits for the commit's CI run and
the deploy that run triggers, printing a line when either changes state, then reads which versions Cloudflare
serves. It waits up to an hour for CI and then up to 30 minutes for the deployment. It needs `gh` and reads
the Cloudflare version tags with a Wrangler login or `CLOUDFLARE_API_TOKEN`. With `PI_SUPERAGENT_TOKEN` or
`ADMIN_TOKEN`, it gives the session up to an hour after deployment to report the commit. The session version
is sufficient when Wrangler credentials are unavailable. `pnpm logs` tails the production Worker's log.

Nimbus caches npm packages and its runtimes in three R2 buckets that every instance in the account shares:
`nimbus-npm-cache`, `nimbus-npm-packument-cache` and `nimbus-runtime-cache-public`. A new account creates them
once (`wrangler r2 bucket create <name>`) and publishes the runtimes with
`CLOUDFLARE_ACCOUNT_ID=<id> pnpm nimbus:runtimes`, which prints the catalog's digest: set it as
`NIMBUS_RUNTIME_CATALOG_SHA256` in `wrangler.sandboxes.jsonc`. Do the same when a Nimbus release ships new runtimes;
Dependabot proposes each release as a weekly pull request. Another deployment, for another repository, is the same two
deploys under their own Worker names and `GITHUB_REPO`, the agent's `script_name` naming its own sandbox Worker.
The sandbox build checks the generated Python fallback catalog digest against the reviewed pin in
`vite.sandboxes.config.ts` and sets that digest in the generated production and verification configurations.

The sandbox release tag fingerprints the generated Worker files, static assets, effective Wrangler configuration,
and browser image. A change keeps the same tag when those release artifacts match.

### Cloudflare Access

Put Cloudflare Access in front of the agent Worker:

1. A self-hosted application for the Worker's hostname, with an allow policy for the people who may chat and, for
   scripts, a service-auth policy for a service token.
2. A second self-hosted application for the chat API paths `<hostname>/api/sessions`, `<hostname>/api/identity`,
   `<hostname>/api/workspaces` and `<hostname>/api/devices`, with a bypass policy for everyone. On those paths the Worker is the gate: it
   accepts a device token, the admin token, or the sign-in cookie Access gave the browser, and refuses everything else
   with 401. Creating a device token (`/api/tokens`) and the app's pages stay behind the first application.
3. Add `<hostname>/api/hooks` to the bypassed paths too: an event trigger's sender presents the trigger's bearer key,
   Slack signs its events with the Slack app's signing secret, which the Worker checks, and an app's sign-in comes back
   to `/api/hooks/oauth/callback` with a one-time state and a cookie of the browser that started it (see
   [Event triggers](integrations.md#event-triggers), [Slack](integrations.md#slack) and [Connected apps](integrations.md#connected-apps-mcp-servers-and-the-vault)). Managing triggers (`/api/triggers`) stays behind
   the first application.
4. One more for `<hostname>/api/p`, with a bypass policy for everyone: a bot's page opens there by its link alone, a
   share token or a short-lived grant the signed-in `/api/pages/<id>` hands out, which the Worker checks. A page's
   own files load from a sandboxed page that carries no cookie, so Access must not stand in front of them.
5. Deploy with `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the first application's
   audience tag), for example `wrangler deploy --var ACCESS_TEAM_DOMAIN:… --var ACCESS_AUD:…`.

### Retired shared instances

The app opens at `/` with a person's workspaces and bots. The old GitHub App and model setup pages are retired.
With an admin bearer, `GET /api/sessions/retired-instances` lists legacy instance IDs. To erase an approved instance,
call `DELETE /api/sessions/retired-instances/<id>`. The directory removes that instance after releasing its session,
computer, browser profile, templates, email address, sealed credentials and reserved repository. Confirm the ID
has disappeared from the list. Any GitHub App registered in GitHub is a separate resource.

To reset the served repository's workspace, send an admin bearer and the body `{ repository, requestId }` to
`POST /api/sessions/repo/reset`. Use the exact repository name and a UUID. Reusing the UUID checks or resumes the
same reset. The repository opens again with a fresh Main bot and its deployment defaults.

## Self-host

The agent also runs on one Linux machine of your own, without a Cloudflare account, with every feature production
has. `wrangler dev --local` serves the production build of both Workers in one workerd process, with every Durable
Object, bucket and the browser's profile on disk, and standard parts stand in for Cloudflare's platform:

| Production                    | On your machine                                                               |
| ----------------------------- | ----------------------------------------------------------------------------- |
| Cloudflare's edge and TLS     | Caddy, from `selfhost/Caddyfile`                                              |
| Cloudflare Access             | Dex (people and passwords) and oauth2-proxy; the agent checks Dex's ID tokens |
|                               | as it checks Access's (`ACCESS_TEAM_DOMAIN` is `<host>/dex`)                  |
| Workers AI (voice)            | whisper.cpp's server, behind `selfhost/ai.mjs`, a Worker bound as `AI`        |
| Email Routing                 | `selfhost/smtp.mjs`, an SMTP server handing mail to the agent's `email()`     |
| The deploy's tag and rollback | `selfhost.mjs upgrade`, which serves the commit and goes back when it fails   |
| Containers                    | the machine's rootless Docker                                                 |

The evidence and the alternatives weighed are in [docs/research/vps-deploy.md](research/vps-deploy.md).

**The machine.** 4 vCPU, 8 GB of memory and 40 GB of disk; no KVM. More cores make voice notes faster: whisper.cpp
runs on the CPU. A stock Ubuntu or Debian kernel, Node.js 24, pnpm 11, Caddy (`apt install caddy`), and, to build
the web app, Bun 1.4 and Rust (rustup); the first build sets up Exact's toolchain once, in about ten minutes. A DNS
name for the machine, for TLS and for webhooks (Slack, triggers, sign-in callbacks) and shared pages, and its MX
record when the workspaces receive mail. Nothing private beside it: the computer's programs reach the machine's
private networks (10/8, 172.16/12, 192.168/16), which production's cannot, though not its loopback services or the
cloud's metadata address. On a VPS with a private network or a LAN of its own, refuse them to the service's user
in the firewall (not tried here).

**Docker, rootless.** The browser needs rootless Docker for the user that runs the agent, with its buildx and
compose plugins (`dockerd-rootless-setuptool.sh install`, `loginctl enable-linger <user>`). Its Chrome runs with its
sandbox on, which needs user namespaces in the container, and miniflare grants a container the privileges for them
only on a rootless daemon (`containerPrivilegesAllowed`); on a rootful one Chrome exits with `setuid sandbox: failed
to move to new namespaces`. `selfhost.mjs` uses the user's rootless daemon when `DOCKER_HOST` names none. Give it
the settings in [The browser's container locally](#the-browsers-container-locally): the bridge and host-gateway
settings always, and the `src_valid_mark` steps when Tailscale runs on the machine. For mail on port 25, let the
user bind it: `sysctl net.ipv4.ip_unprivileged_port_start=25` (in `/etc/sysctl.d/`).

**Install.** The clone is the deployment: its `.dev.vars` holds the settings, as for `pnpm dev`, and its
`.selfhost/` the built `releases`, `current` (the one served), the `state` and the `edge`.

```sh
git clone https://github.com/0x7067/pi-superagent ~/pi-superagent && cd ~/pi-superagent
cp .dev.vars.example .dev.vars                   # the secrets, and the settings below
node scripts/selfhost.mjs edge                   # sign-in and voice; prints Caddy's step
sudo cp .selfhost/edge/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
node scripts/selfhost.mjs person you@example.com # asks for a password
```

Then the service, in `~/.config/systemd/user/pi-superagent.service`, and the first release:

```ini
[Unit]
Description=pi-superagent
After=docker.service
Wants=docker.service

[Service]
WorkingDirectory=%h/pi-superagent/.selfhost/current
ExecStart=/usr/bin/env node scripts/selfhost.mjs start
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable pi-superagent
node scripts/selfhost.mjs upgrade                # builds origin/main, serves it, checks it answers
```

The settings, in `.dev.vars`. The script's own, `PUBLIC_URL`, `PORT`, `SMTP_PORT` and `TLS_*`, may also come from
the environment, which wins; the Workers' secrets and vars come from the file alone, as wrangler hands them over:

- `PUBLIC_URL`, required: the origin people reach, such as `https://agent.example.com`. The web app is built for
  it, Dex issues for it, and the Workers see it as their own origin behind Caddy.
- `EMAIL_DOMAIN`: the domain whose mail reaches the workspaces, received on `SMTP_PORT` (25 unless set).
- `PORT` (8787), the loopback port Caddy forwards to.
- `TLS_CERT` and `TLS_KEY`: a certificate of your own, when Caddy should not get one from Let's Encrypt.
- Any var of the Workers, such as `GITHUB_REPO` for a repository of the deployment's own (empty, so the app opens
  on _Your workspaces_). Set `OAUTH_CLIENT_DOCUMENT` empty, so app sign-ins name this deployment's own client
  document.

On its first start it seeds the computer's runtimes (Python, clang and Ruby, from the `@nimbus-sh/runtime-*`
packages) into the local runtime bucket and pins their catalog, which production does with `pnpm nimbus:runtimes`,
and builds the browser's image; the edge's first start downloads Whisper's model (about 550 MB).

**Sign-in.** A person opening `PUBLIC_URL` signs in with Dex's form, and oauth2-proxy keeps the session; the app
then issues device tokens for the native clients as it does in production. Caddy lets through, unsigned, what
production's Access application bypasses: the webhooks (`/api/hooks/*`), shared pages (`/api/p/*`), and the chat
API for a device token. `selfhost.mjs person <email>` adds a person or changes their password, `--remove` removes
them; to sign in with GitHub or Google instead, add a [Dex connector](https://dexidp.io/docs/connectors/) to
`.selfhost/edge/dex.json`, limited to your people (GitHub's `orgs`, Google's `hostedDomains`): oauth2-proxy and the agent let
in anyone Dex signs in. `ADMIN_TOKEN` still works as in production.

**Upgrade** with `node scripts/selfhost.mjs upgrade [ref]` in the clone: it builds the commit in a release
of its own while the current one keeps serving, serves it, and waits until the agent answers as that commit
(`/api/sessions`' `version`). When it does not within 15 minutes, it serves the release before again and exits 1.
A restart interrupts a command running on a computer, and the conversations resume their tasks. A Durable Object
migration cannot be undone: keep a copy of `.selfhost/state` from before an upgrade that changes one.

**Operate.** The log is the service's: `journalctl --user -u pi-superagent -f` (the edge's:
`docker compose --project-directory ~/pi-superagent/.selfhost/edge logs -f`). Back up `.selfhost/state` and
`.selfhost/edge` while the service
is stopped, or snapshot the disk. `pnpm logs`, `pnpm status` and `deploy:watch` are for production.

## Serve a repository

A workspace serves a repository through the GitHub connector: the repository this deployment is built for
(`GITHUB_REPO`, the `repo:<owner/name>` workspace). The connector
gives the workspace's bots two things and nothing else: the read-only `gh` path in the Worker (see the pieces above),
and git transport in the sandbox Worker, which clones and pushes with the bot's token added on the way out, so the
token never reaches a sandbox.

1. Invite the bot account to the repository with read access, or write access for a bot that pushes.
2. Deploy with `GITHUB_REPO` set and `GITHUB_TOKEN` uploaded to the agent Worker, whose session adds it to git's
   transport as it leaves the sandbox Worker.
3. Optionally, describe in the repository's `AGENTS.md` or README how to run and test it: a bot that works on it reads
   them, as any coding agent working from a checkout does.

Nothing else is configured in the repository: no file there decides what the agent does, and no webhook delivers its
events. A webhook of the repository can still start a bot's work through an [event trigger](integrations.md#event-triggers).

## Configuration

| Name                               | Kind   | Purpose                                                                                                         |
| ---------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`                 | secret | Model access directly through DeepSeek, for models named `deepseek/...`.                                        |
| `OPENCODE_API_KEY`                 | secret | Model access through OpenCode Go, for models named `opencode-go/...`.                                           |
| `OPENROUTER_API_KEY`               | secret | Model access through OpenRouter, for models named `openrouter/...`.                                             |
| `ADMIN_TOKEN`                      | secret | Bearer token for scripts and service calls to the chat API.                                                     |
| `PERSON_TOKEN_SECRET`              | secret | Signs device tokens for clients that act as a named person. Empty disables them.                                |
| `SECRETS_KEY`                      | secret | Seals the workspace's connected apps, MCP tokens and vault logins at rest. Without it none can be kept.         |
| `GITHUB_TOKEN`                     | secret | Classic token of the dedicated bot account, `repo` scope: the `gh` path, and git transport the session signs.   |
| `GITHUB_REPO`                      | var    | The repository this deployment serves (`owner/name`); empty, it serves none.                                    |
| `MAIN_MODEL`, `WORKER_MODEL`       | var    | `<provider>/<model id>` overrides. Both think at `high`. Empty uses the [default](../src/model-ref.ts).         |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | var    | Cloudflare Access application in front of the chat.                                                             |
| `NIMBUS_RUNTIME_CATALOG_SHA256`    | var    | Sandbox Worker: pins the Python, Ruby and clang runtimes Nimbus installs from the shared R2 cache (see Deploy). |

The chat API refuses every request that carries neither a valid Cloudflare Access token, a device token nor the
admin token.

A device token lets a script or app act as you without a browser sign-in. Sign in through Cloudflare Access,
choose **Devices** in the settings, then **Connect another device**, and paste the token into the client. A
token expires 90 days after it is issued, and a device token cannot create another one.

Each token carries an id the Worker records when it issues it ([`src/devices.ts`](../src/devices.ts)): the **Devices**
sheet lists yours with when each was connected, last used and expires, and **Revoke** signs one device out at once,
closing the sockets it holds open, while your other devices stay signed in. Tokens issued before tokens carried an id
stay valid until they expire; they are listed together as **Older devices** once one is used, and **Revoke all older
devices** refuses every one of yours. The same calls serve scripts (`GET /api/devices`, `DELETE /api/devices/<id>`,
`DELETE /api/devices/older`, `POST /api/devices/revoke-others`; see [`src/device-routes.ts`](../src/device-routes.ts)),
and the admin token reaches anyone's with `?person=<email>`:

```sh
curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/devices/older?person=ana@example.com"
```

Rotating `PERSON_TOKEN_SECRET` still revokes every device token at once, and the list then shows only the devices
connected since: each token is recorded with a fingerprint of the secret that signed it.

The app tells the Worker of its own failures, since the Worker cannot see a browser's error: an uncaught error goes
over the session's socket as `client.report` and into the Worker's log as "Client reported a failure", with the
build's commit and the location. Each distinct failure is told once, ten at most per visit.

## CI

CI (`.github/workflows/ci.yml`) runs on the owner's machines through
[runner-up](https://github.com/kunchenguid/runner-up): each job asks for the pool `denguinho-ci` and gets a fresh
container of the CI image, `pi-superagent-ci:latest`. The pool's places are Docker containers on two machines: the
server (x86-64), where runner-up's coordinator runs, and the `ci` Lima VM on Studio (arm64 Ubuntu), which the server
reaches over SSH through Studio (`studio-ci` in the server's SSH config). Each machine builds its own image, for its
own architecture. The image (`ci/runner/Dockerfile`) is GitHub's runner image
with Node, pnpm, bun, the system libraries, rustup and Exact at `sandbox/EXACT_COMMIT` already installed, the lockfile's
packages in pnpm's store, and main's web app built once, so Exact's build caches are warm. A job spends seconds on
setup instead of minutes.

`ci/runner/build.sh` builds the image into the runner machine's Docker when the image label differs from the requested
commit. The systemd user service reads the script and build context from the same `origin/main` commit directly from
Git. It uses the checkout at `~/.local/share/pi-superagent-ci` to fetch commits. Existing work in that checkout
can stay in place during refresh.

Install the units on the coordinator as the user with read access to the repository. Configure one instance per
Docker daemon. The coordinator already reaches Studio's daemon at `ssh://studio-ci`, so the guest needs no GitHub
credentials. On the server, point the instance at the dedicated Docker socket and add a dependency on its service.

```sh
mkdir -p ~/.config/systemd/user
install -m 644 ci/runner/systemd/pi-superagent-ci-image@.service \
  ci/runner/systemd/pi-superagent-ci-image@.timer ~/.config/systemd/user/
systemctl --user edit pi-superagent-ci-image@studio-ci.service
```

Use this drop-in for the Studio instance.

```ini
[Service]
Environment=DOCKER_HOST=ssh://studio-ci
```

Enable the timer for each configured daemon with
`systemctl --user enable --now pi-superagent-ci-image@studio-ci.timer`.
To refresh now, start that instance's service. A job using an older image installs what the lockfile added and sets
up Exact when `sandbox/EXACT_COMMIT` names a different version. To try a Dockerfile change before it merges, run
`ci/runner/build.sh <commit>` with `DOCKER_HOST` pointing to that daemon. The next timer run restores main's image.

For pull requests that add or modify TypeScript source or test files, CI uses Vitest's import graph to select tests.
An empty selection, an unavailable base, a removed or renamed Worker input, or an unknown input runs the full suite.
Documentation, browser shard weights, and source size limits stay out of Worker test selection. So do added, modified and deleted App
contracts, styles, App entry and session sources, data sources, and fixture TypeScript. Exact runs their checks.
Source-boundary lint rejects imports into `app/` from outside it, including type imports. The lint, dependency graph
and App test selection use Vite’s extension order for local runtime file and directory index imports. Use
`pnpm architecture:graph [commit]` to inspect the tracked source edges and dependency cycles for a revision.
Changes to shared files under `src/` still select Worker tests even if the pull request also changes the App. Main
always runs the full suite.
The web app's tests run only when `scripts/app-changed.mjs` finds an app input changed, split over up to six jobs (`pnpm app:test --shard <i>/<n> [files...]`) that
balance the recorded case times in `app/test-times.json`. The longest tests go first, each to the emptiest shard.
For full coverage each four-core job runs two shards concurrently (`scripts/browser-pair.sh`).
Job i of n runs shards i and i+n of 2n. A temporary copy of the tracked files gives the second process
its own app build directory and fixture port. Both must pass. Worker prefixes keep their timing records separate.
Focused selections use one shard per job.
A new test counts as the average until `node scripts/app-test-times.mjs --missing` records its time. The recorder
subtracts the build and runner startup paid once per shard. The same recorder can import raw browser job logs and logs saved with
`gh run view <run> --log --job <job>`. Import completed successful jobs with
`node scripts/app-test-times.mjs --ci-log job-1.log job-2.log`. Use logs from the same runner type when updating the
shard weights. The import checks runner errors and browser totals and rejects duplicate cases before writing.
A pull request whose app inputs are all features' own
files (`app/screens/<name>.contract`, `app/data/<name>.ts`, `app/server/features/<name>.ts`) and test files runs
instead the tests of those features and the smoke set (`entry` and `reload`): a feature's tests are
`app/<name>.test.contract` and each test file whose first line `// covers: …` names it. An existing shared source can also use the focused
run if each App and fixture import path crosses a tested feature file. A source that reaches an entry directly, a
shared source deletion, or a feature with no declared tests keeps the full run. CI adds a shard per 15 selected cases up to the six concurrent jobs across the server and Studio, keeping the same selection.

Main requires full browser coverage when app inputs change. On the first push run of a two-parent merge,
`scripts/browser-ci.mjs` checks GitHub for a successful same-repository PR run on the second parent. All six
full jobs must have passed for the exact merged Git tree. A different tree, focused run, API failure or manual
rerun runs the suite again. Main always builds its own production artifact with the release commit ID.
