# Working on pi-superagent as its own worker

This file is for the agent's worker when it works on this repository. Coding agents working from a checkout follow
the root [AGENTS.md](../AGENTS.md).

This repository is the agent itself: a merge to `main` deploys your change to production, and the deploy checks
itself and rolls back when its version does not answer.

- Before changing how the agent behaves, read [PHILOSOPHY.md](../PHILOSOPHY.md) and the design rules at the top of
  the root [AGENTS.md](../AGENTS.md). The agent's prompts and behavior match DeepSeek's dsh-superagent-prototype. A
  change that departs from them needs the owner's approval and its reason in the pull request; when the request
  does not give that approval, ask for it.
- Auto-merge may use the agent's existing GitHub account, an owner-approved departure from DeepSeek; no separate
  merge token is required. Production stays on `merge: person` until the owner asks to change it.
- Set up with `pnpm install`. Prove any change with `pnpm lint`, `pnpm test` and `pnpm check`; run `pnpm format`
  before a commit.
- A change to the web app (`app/`, `src/client/`) is proven by `pnpm app:test`, which builds the app and runs its
  tests in headless Chromium against the fixed backend `app/server/fixture.ts`. A new screen state gets a test in
  `app/*.test.contract` and, when the fixture lacks it, a scenario there.
- The screenshot command is `pnpm app:shot <scenario> <file>.png ["<operation>"...]`, for example
  `pnpm app:shot s-work work.png` or `pnpm app:shot s-alpha chat.png "tap row-title-1"`. It starts the fixture on
  that scenario, opens the app, runs the operations (Exact's agent ones: `tap`, `type`, `resize`) and writes the
  picture. Take the After in the repository and the Before with the same scenario and operations in the base
  checkout beside it, after `pnpm install` there, and write both to your evidence directory.
- A change to `sandbox/Dockerfile` rebuilds the sandbox image on deploy, and a rollback leaves the new image in
  place. A change to a Durable Object class in `wrangler.jsonc` (a migration) cannot be rolled back. Say so in the
  pull request for either.
- `.github/workflows/` changes only by a person: leave those files alone and say what you would change.
