# pi-superagent

A workspace of permanent bots on Cloudflare. A person opens a workspace in the web app and talks to its main bot and
to chats of their own. Every bot works on the workspace's own computer, a sandbox whose files last across
conversations, restarts and days. A bot confirms a request once, stays quiet while it works, and writes again only
when it needs a decision, cannot finish, or a result is ready.

That last sentence is the whole design: take as little human attention as possible, and give as much value as
possible ([PHILOSOPHY.md](PHILOSOPHY.md), after DeepSeek's
[dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)). The product follows xAI's Grok
Bot ([ADR 0001](docs/adr/0001-bots.md)).

## What a bot can do

- **Work on the workspace's computer**: a [Nimbus](https://nimbus-os.dev/docs/) sandbox with files, a shell, git,
  Node and Python, and a Chrome of its own that a person can watch and take over.
- **Remember** what a person asks it to keep, and save the way it did a task as a **skill**.
- **Run routines** on a schedule, and start work when an outside service calls one of its **triggers**, mails the
  workspace's address, or mentions it in **Slack**.
- **Start subagents** for background work, each in its own sandbox, and hand requests to the workspace's other bots.
- **Use connected apps**, MCP servers and vault logins, without a credential ever reaching the computer or the model.
- **Publish pages** and files to the workspace's Library, and run commands on a person's own **machines**.
- **Serve a GitHub repository** through a read-only `gh` path and token-signed git transport.

Anything that acts outward (a write to GitHub, an email, a call to a connected app) waits for a person's approval
unless a rule allows it.

## Import a bot

Open **Settings → Import a bot**. Paste a listing URL or an **Add** link from the
[xAI bot marketplace](https://x.ai/bot/marketplace), or paste a template code shared by another workspace.
The bot starts with the listing’s name, instructions, memories and published skill text. Routine descriptions
and suggested integrations become setup notes so you can choose the schedule and accounts in your workspace.

## How it works

Each workspace is one Cloudflare Durable Object built on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable): every model call and tool
call is a durable task with a checkpoint, so an evicted instance resumes where it stopped. The sandboxes and the
browser run in a second Worker. The web app is an [Exact](https://github.com/expo/exact) app in `app/` that also
builds for macOS and iOS.

- [docs/architecture.md](docs/architecture.md): workspaces, bots, the computer, approvals, supervision, durability
  and the source layout.
- [docs/app.md](docs/app.md): the app's behaviour, screen by screen.
- [docs/integrations.md](docs/integrations.md): Slack, event triggers, email, a person's own machines, connected apps
  and the vault.
- [docs/operations.md](docs/operations.md): local setup in detail, deploy, Cloudflare Access, configuration and CI.
- [docs/adr/](docs/adr): the decisions behind bots, connectors, extensions and laptops.

## Run it locally

You need Node.js 24 or newer, pnpm 11 and Bun 1.4.

```sh
pnpm install
cp .dev.vars.example .dev.vars                                     # fill in the secrets, once, in the main checkout
pnpm dev                                                           # prints the Worker's address
AGENT_URL=$(pnpm exec portless get pi-superagent) pnpm app:build   # the web app, built for that address
```

`pnpm dev` serves the agent at `http://pi-superagent.localhost:1355` (a worktree gets `<branch>.pi-superagent…`) and
runs the sandbox Worker beside it. Nimbus needs Cloudflare credentials (`wrangler login` or `CLOUDFLARE_API_TOKEN`),
and the browser needs Docker. See [docs/operations.md](docs/operations.md#run-it-locally) for portless, rootless
Docker and the web app's commands.

## Deploy

Every push to `main` deploys through `.github/workflows/deploy.yml` once CI passes; the deploy checks that the new
version answers and rolls back when it does not. `pnpm deploy:watch [commit]` follows a commit until production
serves it. Deploying by hand, Cloudflare Access and a new account's setup are in
[docs/operations.md](docs/operations.md#deploy).

## Configuration

| Name                                                         | Kind   | Purpose                                                                       |
| ------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY` | secret | Model access, for models named `deepseek/…`, `opencode-go/…`, `openrouter/…`. |
| `ADMIN_TOKEN`                                                | secret | Bearer token for scripts and service calls to the chat API.                   |
| `PERSON_TOKEN_SECRET`                                        | secret | Signs device tokens. Empty disables them.                                     |
| `SECRETS_KEY`                                                | secret | Seals connected apps, MCP tokens and vault logins at rest.                    |
| `GITHUB_TOKEN`                                               | secret | The bot account's classic token (`repo` scope).                               |
| `GITHUB_REPO`                                                | var    | The repository this deployment serves (`owner/name`); empty, none.            |
| `MAIN_MODEL`, `WORKER_MODEL`                                 | var    | `<provider>/<model id>` of the main agent and of subagents.                   |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`                           | var    | The Cloudflare Access application in front of the chat.                       |
| `NIMBUS_RUNTIME_CATALOG_SHA256`                              | var    | Sandbox Worker: pins the runtimes Nimbus installs.                            |

## Commands

```sh
pnpm dev                # local development and end-to-end verification
pnpm test               # test suite, in workerd with a scripted model and an in-memory sandbox
pnpm lint               # test guards: no real clocks, timers, network, retries, mocks or snapshots
pnpm check              # formatting, types, build, and deploy dry run
pnpm app:test           # the web app's tests in headless Chromium
pnpm run deploy         # build and deploy the agent Worker
pnpm deploy:watch       # follow a commit through CI and the deploy
```

End-to-end verification with the real model and real sandboxes follows
[`.claude/skills/verify-pi-superagent`](.claude/skills/verify-pi-superagent/SKILL.md).

## Credits

Started from the [pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare) sample (MIT), and
modeled on [pi-superagent](https://github.com/aicodewith-team/pi-superagent), a port of DeepSeek's prototype.
