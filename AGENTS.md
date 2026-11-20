# pi-superagent

Read [PHILOSOPHY.md](PHILOSOPHY.md) before changing anything. Its principle, _take as little human attention as
possible, and give as much value as possible_, decides every design question here:

- The agent acts only when asked or when a written rule allows it, and speaks only when a person must act or can use
  a result. It stays quiet during work, and external actions stay within the requested scope.
- The main conversation routes, relays and can look at the work; it changes nothing. A work item's worker reads the
  sources, decides, implements and verifies. Each work item stays with its worker through verification and commit;
  unfinished work returns to a worker.
- Prefer a default to a setting, and an attribute of an existing concept to a new concept.
- The web UI shows first what waits for a person. A healthy state takes no space.
- The agent's prompts and behavior match DeepSeek's
  [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/main/prompts), with Slack
  in place of Feishu and the web UI in place of their panel. A change that departs from theirs needs the owner's
  approval and its reason in the pull request.
- Approved departure: auto-merge may use the agent's existing GitHub account, with no separate merge token.
  Production runs `merge: auto`, which the owner asked for; the delivery policy still bounds it.

[README.md](README.md) explains how the system works and how to run, test and deploy it.

## Working on this repository

This section is for coding agents working on the repository from a checkout, such as Claude Code. The agent's own
worker, when it works on this repository, follows [.pi/AGENTS.md](.pi/AGENTS.md) instead. A rule that holds for both
goes in both files.

### Pi-durable first

Maximize pi-durable's ownership of generic conversation, transcript, storage, task, recovery, and tool mechanisms.
Before adding or changing one, inspect the pinned package's public exports and implementation. Use its primitives
through thin host adapters and replace local copies when touching them. If no public primitive meets the contract,
pursue the missing capability upstream even when a local implementation would be quicker. Verify import and behavior
on the affected hosts. Keep product policy, presentation, and platform integration in pi-superagent.

### Development and delivery

The agent serves this repository itself (`.pi/superagent.yml`): a merge to `main` deploys to production, and the
deploy checks itself and rolls back when its version does not answer.

- After a merge, `pnpm deploy:watch [commit]` follows the commit through CI and the deploy and exits 0 only when
  production serves it; run it in the background rather than writing a poll of your own. With `PI_SUPERAGENT_TOKEN`
  (a device token) it also waits until the session's own code runs the commit. `pnpm status` prints what the session
  runs and holds, and flags a running work item no run task serves. `pnpm logs` tails the production Worker's log.

- Set up with `pnpm install`, and run `pnpm format` before a commit. Push early and let CI prove the change: a draft
  pull request from the first push is expected, not a failure, and CI (`.github/workflows/ci.yml`) runs `pnpm lint`
  and `pnpm check`, the Vitest files the change reaches, and the web app's tests when `scripts/app-changed.mjs` finds
  an app input changed. Read the result in the pull request's checks (`gh pr checks`) and fix a red check by pushing
  again rather than re-running the suites here. A work item marks its pull request ready for review only when the
  checks of its head commit are green: a worker's long local run proves nothing the pull request does not show
  on its own.
- The system's state machines are inventoried in [docs/state-machines.md](docs/state-machines.md). A work item's
  status moves only through `moveWorkStatus` (src/workitems.ts), whose legal edges are declared beside the states in
  `WORK_STATUS_MOVES` (src/protocol.ts) and frozen by test/work-status.test.ts.
- On the first turn, finish after pushing so the harness can open the pull request; inspect its checks in later turns.
  Skip a local suite only when the repository's CI definition covers it for this change. If CI is absent or filters
  out a required suite, run it locally and record the result; missing checks prove nothing.
- Locally, run only the cheap checks that catch a mistake before it costs a CI round: `pnpm format:check`, `pnpm lint`,
  the type check (`pnpm exec tsc -p tsconfig.json && pnpm exec tsc -p tsconfig.client.json`) and
  `pnpm test --changed <base>` for the Vitest files your change reaches. Leave `pnpm test` over the whole suite, and
  `pnpm check`'s builds and deploy dry run, to CI.
- A change to the agent, its subagents, the sandbox or the GitHub flow is proven end to end with the real model and
  real sandboxes by the `verify-pi-superagent` skill (`.claude/skills/verify-pi-superagent`).
- Tests assert outcomes, state and side effects, not prompt wording or prose. Verify a prompt change by driving the
  real worker and checking what it does and delivers.
- A change to the web app (`app/`, `src/client/`) is proven by `pnpm app:test`, which builds the app and runs its
  tests in headless Chromium against the fixed backend `app/server/fixture.ts`; CI runs all of it in three shards, so
  locally run only the contract file of the screen or flow you changed, `pnpm app:test <screen>.test.contract` (a path
  inside `app/`), and take the picture below, which CI cannot. A new screen state gets a test in
  `app/*.test.contract` and, when the fixture lacks it, a scenario there. That proof, not the files the change
  touches, decides whether it merges itself: under `merge: auto` a proven, green app change merges exactly as any
  other does, and the worker's closing words decide nothing.
- A Before and After pair of the changed screen, after the tests pass:
  `pnpm app:shot <scenario> <file>.png ["<operation>"...]`, for example `pnpm app:shot s-work work.png` or
  `pnpm app:shot s-alpha chat.png "tap row-title-1"`. It starts the fixture on that scenario, opens the app, runs the
  operations (Exact's agent ones: `tap`, `type`, `resize`) and writes the picture. Take the After in your checkout
  and the Before with the same scenario and operations in a checkout of the base revision:
  `git worktree add ../base origin/<base>`, then `pnpm install` and `pnpm app:shot` there. Label them Before and
  After and name each one's commit. After-only evidence is incomplete: when the Before cannot be taken, say so and
  leave the change unverified.
- `pnpm app:test` and `pnpm app:shot` build the app and drive headless Chromium, so they take minutes here rather than
  seconds: in a Linux sandbox the tests took about ten minutes and one picture about half a minute, plus about nine
  minutes of Exact's one-time toolchain build where it is not built yet. Give both a generous budget, and run anything
  that takes minutes in the background (`nohup pnpm app:test > /tmp/app-test.log 2>&1 &`), then poll the log with a
  handful of short `tail`s, not a tight loop and not one `bash` call held open, since a call that overruns is killed.
  Exit code 124 means that budget was too small, not that the change is wrong: raise it rather than reading the
  failure as a test failure.
- A change to a behaviour only a device reports — the keyboard's inset, a rotation, a safe-area edge, focus after
  the keyboard closes, a connection that goes silent — is proven in two named halves, never as a whole. Its **logic**
  is what the app does with that input, and a contract test proves it in the web host by feeding the input the
  platform would: the layout viewport the keys leave (`resize 390x508` for a 336-point keyboard on a 390x844 phone,
  iOS ending the page at the keyboard's top), a rotated size (`resize 844x390`), or the fixture's silent socket
  (`POST /test/mode {"socket": "silent"}`). Its **platform integration** is that the device reports it, which no test
  here can prove: the pull request names that in one line, what was not proven and the exact steps a person follows on
  a device to confirm it. The change is ready for review when the logic is green and that line is written, it is never
  described as fully proven, and a pull request that touches such a path without the line fails review.
- A change to `sandbox/Dockerfile` rebuilds the sandbox image on deploy, and a rollback leaves the new image in
  place. A change to a Durable Object class in `wrangler.jsonc` or `wrangler.sandboxes.jsonc` (a migration) cannot be
  rolled back. Say so in the pull request for either.
- The sandboxes are a Worker of their own (`wrangler.sandboxes.jsonc`), deployed only when what it ships changes, so
  a deploy of the agent never resets a build or a push in a sandbox. Code the sandboxes run belongs in
  `src/sandboxes.ts` and `src/sandbox/`; the agent reaches them only through their Durable Object bindings.
