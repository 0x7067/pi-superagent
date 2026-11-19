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
  merge token is required. Production runs `merge: auto`, which the owner asked for; the delivery policy still
  bounds it.
- Set up with `pnpm install`, and run `pnpm format` before a commit. Push early and let CI prove the change: a draft
  pull request from your first push is expected, not a failure, and CI (`.github/workflows/ci.yml`) runs `pnpm lint`
  and `pnpm check`, the Vitest files your change reaches, and the web app's tests when the change reaches the app.
  Read the result in the pull request's checks with `gh pr checks`, and fix a red check, or a rebase that resolved a
  conflict, by pushing again rather than redoing the suites here. The work item marks the pull request ready for
  review only when the checks of its head commit are green.
- On the first turn, finish after pushing so the harness can open the pull request; inspect its checks in later turns.
  Skip a local suite only when the repository's CI definition covers it for this change. If CI is absent or filters
  out a required suite, run it locally and record the result; missing checks prove nothing.
- Locally, run only the cheap checks that catch a mistake before it costs a CI round: `pnpm format:check`, `pnpm lint`,
  the type check (`pnpm exec tsc -p tsconfig.json && pnpm exec tsc -p tsconfig.client.json`) and
  `pnpm test --changed <base>` for the Vitest files your change reaches. Leave `pnpm test` over the whole suite, and
  `pnpm check`'s builds and deploy dry run, to CI.
- A change to the web app (`app/`, `src/client/`) still needs its own proof, because CI cannot look at a screen: the
  contract file of the screen or flow you changed, `pnpm app:test <screen>.test.contract` (a path inside `app/`),
  against the fixed backend `app/server/fixture.ts`, and the screenshot pair below. CI runs all of the app's tests in
  three shards. A new screen state gets a test in `app/*.test.contract` and, when the fixture lacks it, a scenario
  there.
- The screenshot command is `pnpm app:shot <scenario> <file>.png ["<operation>"...]`, for example
  `pnpm app:shot s-work work.png` or `pnpm app:shot s-alpha chat.png "tap row-title-1"`. It starts the fixture on
  that scenario, opens the app, runs the operations (Exact's agent ones: `tap`, `type`, `resize`) and writes the
  picture. Take the After in the repository and the Before with the same scenario and operations in the base
  checkout beside it, after `pnpm install` there, and write both to your evidence directory.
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
  place. A change to a Durable Object class in `wrangler.jsonc` (a migration) cannot be rolled back. Say so in the
  pull request for either.
- `.github/workflows/` changes only by a person: leave those files alone and say what you would change.
