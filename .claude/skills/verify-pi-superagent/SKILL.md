---
name: verify-pi-superagent
description: Verify pi-superagent behavior end to end with the real model and real sandboxes, on a local Worker by default and on a deployed copy only for what needs Cloudflare. Use after changing agent, subagent, sandbox, workspace or GitHub-connector code, before claiming a feature works.
---

# Verify pi-superagent

`pnpm test` uses a scripted model and an in-memory sandbox. It proves the logic. End-to-end verification drives the
real model, the Nimbus sandbox, the Linux sandbox container and GitHub, and it runs locally: `pnpm dev` starts the
agent Worker in workerd, the same runtime Cloudflare runs, in seconds instead of a 10 to 15 minute deploy. Each file
in `features/` is one behavior with the command that drives it and what a pass looks like.

## Local (default)

`pnpm dev` runs `wrangler.jsonc`'s `env.verify`: no Cloudflare Access, the test repository
`0x7067/pi-superagent-local` (production serves this repository itself, `0x7067/pi-superagent`), and the sandbox
Worker beside it (`wrangler.sandboxes.jsonc`'s `env.verify`), so subagent tools run locally. Its R2 caches are the account's shared buckets, reached remotely.

1. `.dev.vars` (from `.dev.vars.example`; a worktree copies the main checkout's through `.worktreeinclude`) holds
   the model key (`OPENCODE_API_KEY`, or `OPENROUTER_API_KEY` with
   `MAIN_MODEL` and `WORKER_MODEL` set to `openrouter/<model id>` there), an
   `ADMIN_TOKEN` (any value; without Access the Worker refuses every call that lacks it), a `PERSON_TOKEN_SECRET`
   (any value; device tokens and the web app need it) and the bot's `GITHUB_TOKEN`.
   Cloudflare credentials (`wrangler login` or `CLOUDFLARE_API_TOKEN`) let the remote R2 caches connect.
2. Docker must give containers FUSE (see "Run it locally" in docs/operations.md). On Linux that is rootless Docker:
   `DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock pnpm dev` (the rootless daemon's socket; a terminal such as
   Rex can point `XDG_RUNTIME_DIR` elsewhere). The first start builds `sandbox/Dockerfile` (about four minutes);
   later starts take about 15 seconds. It runs through portless and prints its address,
   `http://<branch>.pi-superagent.localhost:1355` in a worktree (docs/operations.md, "Run it locally"). The scripts here run in
   Node, which resolves that name only after `pnpm exec portless hosts sync`; without it, export `AGENT_URL` as the
   `Local:` address Vite prints. A recipe that runs two Workers side by side starts each with
   `PORTLESS=0 pnpm dev --port <n> --strictPort`. Build the web app for the address the browser uses:
   `AGENT_URL=$AGENT_URL pnpm app:build` ([features/ui.md](features/ui.md)).
   If `pnpm dev` stops with `Failed to start the remote proxy session` because the domain is behind Cloudflare Access,
   the remote AI binding cannot start: delete the `"ai": { "binding": "AI" }` line under `env.verify` in `wrangler.jsonc`
   for the run, then restore it (`git checkout wrangler.jsonc`) and never commit that change.
3. Export `ADMIN_TOKEN`. The `curl` checks send it as `Authorization: Bearer $ADMIN_TOKEN`; `scripts/live-chat.mjs`
   sends `ADMIN_TOKEN` in the socket's `?token=`, so a device token works in its place. To act as a named person, mint
   a device token with `node .claude/skills/verify-pi-superagent/mint-device-token.mjs` while `pnpm dev` runs
   ([features/device-tokens.md](features/device-tokens.md)); a token signed offline is refused.

Doctor, before the first feature and after anything unexpected:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"  # 200
DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock docker info --format '{{.SecurityOptions}}'  # name=rootless
ls /dev/fuse
```

`live-chat.mjs` writes in the main conversation, as a person does, and prints only what follows its start; the local
Worker keeps the session in the worktree's `.wrangler/`. Close anything a campaign opened in the test repository.

## Permanent staging

The Ravn staging site is [pi-superagent-verify](https://pi-superagent-verify.pedroguimaraes.workers.dev/).
It runs the workspace app behind its own Cloudflare Access application, separate from production and from the
local `env.verify` recipe.
Use local verification for legacy single-repository and device-token checks.

Deploy `pnpm sandboxes:deploy:verify --pin` first when its code or pinned image changed, then
`pnpm run deploy:verify`, then `pnpm sandboxes:deploy:verify --pin` again, which deletes a class the agent has just
stopped binding. The agent deploy reads the existing Ravn policy and audience through the Cloudflare
CLI profile `ravn`. It checks the staging Worker target and serves personal workspaces without a repository.

Drive the first-run flow through [features/onboarding.md](features/onboarding.md). Clean up only the workspace the
run creates. Keep the verification Workers and their Access rules for future runs.

## Features

- [features/onboarding.md](features/onboarding.md): Ravn sign-in, first workspace, first bot, and a return visit.

- [features/workspaces.md](features/workspaces.md): a workspace a person creates, with no repository, and its bot on
  the workspace's computer.
- [features/sandbox.md](features/sandbox.md): the Nimbus sandbox, in the sandbox Worker, runs node, git, Python, files and
  commits.
- [features/subagents.md](features/subagents.md): the main agent spawns a background subagent and wakes on its result.
- [features/github-connector.md](features/github-connector.md): the repository's workspace reads GitHub through the
  read-only `gh` path and is refused a write.
- [features/auth.md](features/auth.md): the chat API refuses callers without the admin token, a device token or an
  Access sign-in.
- [features/device-tokens.md](features/device-tokens.md): a device token the Worker recorded admits a named person to
  the API and the socket, until it is revoked.
- [features/ui.md](features/ui.md): the Exact web app loads, signs in with a device token and follows a session live.
- [features/app-tests.md](features/app-tests.md): the app's tests and screenshot run beside another checkout's fixture.
- [features/app-shot.md](features/app-shot.md): `pnpm app:shot` writes the screenshot a visual change needs.
- [features/conversations.md](features/conversations.md): the session holds the main conversation and the ones tasks
  own; chats an older version made are not listed, opened, prompted or searched.
- [features/drafts.md](features/drafts.md): a draft a person is writing survives a reload.
- [features/turns.md](features/turns.md): a turn's work folds behind its footer.
- [features/running.md](features/running.md): a running turn says what it is doing, and for how long.
- [features/selection-quoting.md](features/selection-quoting.md): a person quotes part of a reply.

Keep the evidence: the scripts print full transcripts; save the output with the PR.
