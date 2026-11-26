# pi-superagent

Read [PHILOSOPHY.md](PHILOSOPHY.md) before changing anything. Its principle, _take as little human attention as
possible, and give as much value as possible_, decides every design question here:

- The agent acts only when asked, directly or through a schedule or trigger a person made, and speaks only when a
  person must act or can use a result. It stays quiet during work, and external actions stay within the requested scope.
- Every bot of a workspace, the main conversation included, works on the workspace's computer; a subagent works in a
  sandbox of its own and reports back ([ADR 0001](docs/adr/0001-bots.md)).
- Prefer a default to a setting, and an attribute of an existing concept to a new concept.
- The web UI shows first what waits for a person. A healthy state takes no space.
- The agent's prompts and behavior match DeepSeek's
  [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/main/prompts), with the
  web UI in place of their panel. A change that departs from theirs needs the owner's approval and its reason in the
  pull request; the bots' departures are approved in ADR 0001.

[README.md](README.md) gives the overview and how to run, test and deploy it; `docs/architecture.md`,
`docs/app.md`, `docs/integrations.md` and `docs/operations.md` hold the detail.

## Working on this repository

This section is for coding agents working on the repository from a checkout, such as Claude Code, and for a bot of
the agent's own workspace that works on it from the workspace's computer. Such a bot leaves `.github/workflows/` to a
person and says what it would change there.

### Pi-durable first

Maximize pi-durable's ownership of generic conversation, transcript, storage, task, recovery, and tool mechanisms.
Before adding or changing one, inspect the pinned package's public exports and implementation. Use its primitives
through thin host adapters and replace local copies when touching them. If no public primitive meets the contract,
pursue the missing capability upstream even when a local implementation would be quicker. Verify import and behavior
on the affected hosts. Keep product policy, presentation, and platform integration in pi-superagent.

### Where code goes

Several agents change this repository at once, and their changes collide where every feature appends to one file:
`app/app.contract`, `app/app.ts`, `app/server/fixture.ts` and `src/session.ts`. The target is one file per feature,
so a feature's change stays in its own files:

- A screen's view, with the state, derives, actions and tasks only it uses: `app/screens/<screen>.contract`. Its view
  is a component the root shows, which `inject`s what it reads of the root's state; its logic is a `members App`
  block, so state that outlives the screen still lives as long as the app and the tests read it as before. Shapes and
  fns several files need go in `app/screens/shapes.contract`, leaf components in `app/screens/parts.contract`. The
  root `app/app.contract` keeps the routes, the gates, the stack and the state several screens share, and `provide`s
  it. A screen uses only those two files; the chat's regions (composer, approval card, details panel, computer) are
  the one exception, named in `scripts/size-limits.json`.
- A screen's data sources from `app/app.ts`: `app/data/<feature>.ts`, exporting `<feature>Sources`, which `app.ts`
  spreads into `sources`.
- An app test file names the features beyond its own name that its tests reach in a first line `// covers: …`, so
  that a pull request touching only a feature's files runs its tests (docs/operations.md).
- A feature's fixture data and handlers: `app/server/features/<feature>.ts`.
- A Worker feature's commands and methods: a module `src/<feature>.ts` that `Session` calls, as `src/schedule.ts` and
  `src/triggers.ts` are.

Put new code in its feature's file when that file or its pattern exists, and otherwise beside the feature's existing
code in the shared file, for its split to move. `pnpm lint` runs `scripts/size-guard.mjs`, which fails when a file
under `app/` or `src/` grows past its ceiling in `scripts/size-limits.json` (1,500 lines unless named there) or a
screen uses another screen's file. A ceiling only goes down: move code to its feature's file rather than raise one.

### Development and delivery

The agent's production deployment serves this repository itself (`GITHUB_REPO`): a merge to `main` deploys to
production, and the
deploy checks itself and rolls back when its version does not answer.

- After a merge, `pnpm deploy:watch [commit]` follows the commit through CI and the deploy and exits 0 only when
  production serves it; run it in the background rather than writing a poll of your own. With `PI_SUPERAGENT_TOKEN`
  (a device token) it also waits until the session's own code runs the commit. `pnpm status` prints the commit the
  session runs and its live tasks. `pnpm logs` tails the production Worker's log.

- Set up with `pnpm install`, and run `pnpm format` before a commit. Push early and let CI prove the change: a draft
  pull request from the first push is expected, not a failure, and CI (`.github/workflows/ci.yml`) runs `pnpm lint`
  and `pnpm check`, the Vitest files the change reaches, and the web app's tests when `scripts/app-changed.mjs` finds
  an app input changed: for a change confined to features' own files, only those features' tests and a smoke set
  (docs/operations.md), and on main all of them. Read the result in the pull request's checks (`gh pr checks`) and
  fix a red check by pushing again rather than re-running the suites here. A pull request is ready for review only when the checks of its head
  commit are green: a long local run proves nothing the pull request does not show on its own.
- Skip a local suite only when the repository's CI definition covers it for this change. If CI is absent or filters
  out a required suite, run it locally and record the result; missing checks prove nothing.
- Locally, run only the cheap checks that catch a mistake before it costs a CI round: `pnpm format:check`, `pnpm lint`,
  the type check (`pnpm exec tsc -p tsconfig.json && pnpm exec tsc -p tsconfig.client.json`) and
  `pnpm test --changed <base>` for the Vitest files your change reaches. Leave `pnpm test` over the whole suite, and
  `pnpm check`'s builds and deploy dry run, to CI.
- A change to the agent, its subagents, the sandbox or the GitHub connector is proven end to end with the real model and
  real sandboxes by the `verify-pi-superagent` skill (`.claude/skills/verify-pi-superagent`).
- Tests assert outcomes, state and side effects, not prompt wording or prose. Verify a prompt change by driving the
  real agent and checking what it does and delivers.
- A change to the web app (`app/`, `src/client/`) is proven by `pnpm app:test`, which builds the app and runs its
  tests in headless Chromium against the fixed backend `app/server/fixture.ts`; CI runs all of it in three shards, so
  locally run only the contract file of the screen or flow you changed, `pnpm app:test <screen>.test.contract` (a path
  inside `app/`), and take the picture below, which CI cannot. A new screen state gets a test in
  `app/*.test.contract` and, when the fixture lacks it, a scenario there.
- A Before and After pair of the changed screen, after the tests pass:
  `pnpm app:shot <scenario> <file>.png ["<operation>"...]`, for example `pnpm app:shot s-chats chats.png` or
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
- A change to `browser/` rebuilds its image on deploy, and a rollback leaves the new image
  in place. The browser image links x264 (GPL): never push it anywhere but Cloudflare's private registry. A change to a Durable Object class in `wrangler.jsonc` or `wrangler.sandboxes.jsonc` (a migration) cannot be
  rolled back. Say so in the pull request for either.
- The sandboxes are a Worker of their own (`wrangler.sandboxes.jsonc`), deployed only when what it ships changes, so
  a deploy of the agent never resets a build or a push in a sandbox. Code the sandboxes run belongs in
  `src/sandboxes.ts` and `src/sandbox/`; the agent reaches them only through their Durable Object bindings.
