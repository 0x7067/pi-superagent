---
name: verify-pi-superagent
description: Verify pi-superagent behavior end to end against a deployed copy (agent Worker + Nimbus sandbox Worker). Use after changing agent, subagent, sandbox or GitHub-flow code, before claiming a feature works.
---

# Verify pi-superagent

Local tests (`pnpm test`) use a scripted model and an in-memory sandbox. They prove the logic; only a deployed copy
proves the real model, the Nimbus sandbox and Cloudflare's runtime. Each file in `features/` is one behavior with the
command that drives it and what a pass looks like.

## Setup

1. `.dev.vars` holds `OPENROUTER_API_KEY`, `NIMBUS_JWT_SECRET` and `ADMIN_TOKEN` (see `.dev.vars.example`).
2. Deploy the sandbox Worker once: `CLOUDFLARE_ACCOUNT_ID=… NIMBUS_JWT_SECRET=… nimbus/deploy.sh`. Copy the
   `NIMBUS_RUNTIME_CATALOG_SHA256` it prints into `nimbus/wrangler.jsonc` and run `npx wrangler deploy` there again.
3. Deploy the agent Worker: `pnpm run deploy && pnpm exec wrangler secret bulk .dev.vars`.
4. Export `AGENT_URL` (the agent Worker's URL) and credentials for the scripts below: `CF_ACCESS_CLIENT_ID` and
   `CF_ACCESS_CLIENT_SECRET` (an Access service token allowed by the application's policy) when Cloudflare Access is
   in front of the Worker, otherwise `ADMIN_TOKEN`. Access stops a request that carries only the admin token.

## Features

- [features/sandbox.md](features/sandbox.md): the Nimbus sandbox runs commands, files and git.
- [features/subagents.md](features/subagents.md): the main agent spawns a background subagent and wakes on its result.
- [features/github-flow.md](features/github-flow.md): an allowed mention on an issue becomes a pull request.
- [features/linux-sandbox.md](features/linux-sandbox.md): a repository with `sandbox: linux` runs Go and `node --test`.
- [features/auth.md](features/auth.md): the chat API refuses callers without Cloudflare Access or the admin token.

Keep the evidence: the scripts print full transcripts; save the output with the PR.
