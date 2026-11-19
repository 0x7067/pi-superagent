---
name: verify-pi-superagent
description: Verify pi-superagent behavior end to end with the real model and real sandboxes, on a local Worker by default and on a deployed copy only for what needs Cloudflare. Use after changing agent, subagent, sandbox or GitHub-flow code, before claiming a feature works.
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
   (any value; device tokens and the web app need it), the bot's `GITHUB_TOKEN` and a `GITHUB_WEBHOOK_SECRET`.
   Cloudflare credentials (`wrangler login` or `CLOUDFLARE_API_TOKEN`) let the remote R2 caches connect.
2. Docker must give containers FUSE (see the README's "Run it locally"). On Linux that is rootless Docker:
   `DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock pnpm dev` (the rootless daemon's socket; a terminal such as
   Rex can point `XDG_RUNTIME_DIR` elsewhere). The first start builds `sandbox/Dockerfile` (about four minutes);
   later starts take about 15 seconds. It runs through portless and prints its address,
   `http://<branch>.pi-superagent.localhost:1355` in a worktree (README, "Run it locally"). The scripts here run in
   Node, which resolves that name only after `pnpm exec portless hosts sync`; without it, export `AGENT_URL` as the
   `Local:` address Vite prints. A recipe that runs two Workers side by side starts each with
   `PORTLESS=0 pnpm dev --port <n> --strictPort`. Build the web app for the address the browser uses:
   `AGENT_URL=$AGENT_URL pnpm app:build` ([features/ui.md](features/ui.md)).
3. For the GitHub features, forward the test repository's webhooks to the local Worker, as yourself rather than the
   bot (a shell that sourced `.dev.vars` has the bot's `GITHUB_TOKEN`; unset it first). The forwarder prints nothing;
   [features/github-flow.md](features/github-flow.md) reads each delivery's answer from its hook:

   ```sh
   gh webhook forward --repo=0x7067/pi-superagent-local --url=$AGENT_URL/api/github/webhook \
     --events=issues,issue_comment,pull_request,pull_request_review,pull_request_review_comment \
     --secret="$GITHUB_WEBHOOK_SECRET"
   ```

   A repository takes one forwarder. `Hook already exists` means a stale one: delete the `cli` hook from
   `gh api repos/0x7067/pi-superagent-local/hooks` and start again.

4. Export `ADMIN_TOKEN`. The `curl` checks send it as `Authorization: Bearer $ADMIN_TOKEN`; `scripts/live-chat.mjs`
   sends `ADMIN_TOKEN` in the socket's `?token=`, so a device token works in its place.

Doctor, before the first feature and after anything unexpected:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"  # 200
DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock docker info --format '{{.SecurityOptions}}'  # name=rootless
ls /dev/fuse
env -u GITHUB_TOKEN gh api repos/0x7067/pi-superagent-local/hooks --jq '.[]|.name'                    # cli, once
```

`live-chat.mjs` writes in the main conversation, as a person does, and prints only what follows its start; the local
Worker keeps the session in the worktree's `.wrangler/`. A feature that changes `.pi/superagent.yml` commits to the test repository's base
branch; put the file back when it is done. Close the issues and pull requests a campaign opened in the test
repository, and stop the forwarder.

## Deployed copy

Only Cloudflare proves the deploy itself and the container platform's own behavior. The copy has no Cloudflare Access
either: [features/auth.md](features/auth.md) checks Access on production after merge, with requests that change
nothing. For the rest, deploy the copy `pi-superagent-verify` from the same `env.verify`, never
production (`pi-superagent`). It gets its own Durable Objects and container application
(`pi-superagent-sandboxes-linuxsandbox-verify`), in its sandbox Worker `pi-superagent-sandboxes-verify`, which
`pnpm sandboxes:deploy:verify` deploys first. Every secret command carries the verify target; leave it off and you hit
production.

1. Keep the copy's secrets in a mode 600 file outside the repo, fresh per copy, with a new `ADMIN_TOKEN` and
   `PERSON_TOKEN_SECRET` plus the model key from `.dev.vars`:
   `printf 'ADMIN_TOKEN=%s\nPERSON_TOKEN_SECRET=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 32)" >> <file>`.
   The GitHub features also need the bot's `GITHUB_TOKEN` and a `GITHUB_WEBHOOK_SECRET` the repository webhook shares;
   Slack needs the variables in [features/slack.md](features/slack.md). Never put production's `ADMIN_TOKEN` or
   `PERSON_TOKEN_SECRET` on the copy.
2. Build and deploy the copy with `pnpm run deploy:verify`. `wrangler` prints `Deployed pi-superagent-verify` and the
   URL. The build fixes the deploy target, so `wrangler deploy --env verify` after a plain build deploys to
   production; no other deploy command is used.
3. Load the secrets on the copy by name: `pnpm exec wrangler secret bulk <secrets-file> --name pi-superagent-verify`.
   Read the `Worker "pi-superagent-verify"` line it prints.
4. Export `AGENT_URL=https://pi-superagent-verify.<account-subdomain>.workers.dev` and `ADMIN_TOKEN` (from the file).
   For the GitHub features, point a repository webhook at the copy instead of running a forwarder.

Before and after a campaign, `pnpm exec wrangler deployments list --name pi-superagent` and
`pnpm exec wrangler containers list` should show production's latest deployment and
`pi-superagent-sandboxes-linuxsandbox` unchanged. When it ends, delete the copy: `pnpm exec wrangler delete
pi-superagent-verify` and `pnpm exec wrangler delete pi-superagent-sandboxes-verify`, then
`pnpm exec wrangler containers delete <ID>` for `pi-superagent-sandboxes-linuxsandbox-verify` only.

## Features

- [features/onboarding.md](features/onboarding.md): Ravn sign-in, isolated GitHub and provider setup, and scoped chat.

- [features/admission.md](features/admission.md): main-conversation written-rule judgments, observe mode and active admission.

- [features/sandbox.md](features/sandbox.md): the Nimbus sandbox, in the sandbox Worker, runs node, git, Python, files and
  commits.
- [features/subagents.md](features/subagents.md): the main agent spawns a background subagent and wakes on its result.
- [features/github-flow.md](features/github-flow.md): an allowed mention on an issue becomes a pull request.
- [features/linux-sandbox.md](features/linux-sandbox.md): a repository with `sandbox: linux` runs Go and `node --test`.
- [features/grant.md](features/grant.md): each work item says who asked for it and what let them in.
- [features/slack.md](features/slack.md): a Slack mention or a triaged channel message becomes a work item.
- [features/auth.md](features/auth.md): the chat API refuses callers without the admin token, a device token or an
  Access sign-in.
- [features/device-tokens.md](features/device-tokens.md): a signed device token admits a named person to the API and the socket.
- [features/ui.md](features/ui.md): the Exact web app loads, signs in with a device token and follows a session live.
- [features/app-tests.md](features/app-tests.md): the app's tests and screenshot run beside another checkout's fixture.
- [features/app-shot.md](features/app-shot.md): `pnpm app:shot` writes the screenshot a visual change needs.
- [features/conversations.md](features/conversations.md): the session holds the main conversation and the ones tasks
  own; chats an older version made are not listed, opened, prompted or searched.

Keep the evidence: the scripts print full transcripts; save the output with the PR.
