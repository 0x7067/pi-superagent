# The app's tests and screenshot beside another checkout's

Needs nothing from the local Worker: the app's tests and `pnpm app:shot` run against the fixed backend
(`app/server/fixture.ts`). Another checkout on the same machine runs its own fixture; stand in for it with any other
server on port 4801, the one every checkout once shared. Not this checkout's own fixture: Exact replaces that one.

```sh
bun -e 'Bun.serve({ hostname: "127.0.0.1", port: 4801, fetch: () => new Response("another checkout") })' &
curl -s http://127.0.0.1:4801   # another checkout
pnpm app:test 2>&1 | grep -E '^test: |^[0-9]+ passed|already answers' | tee app-tests.log
pnpm app:test 2>&1 | grep -E '^test: ' | tee -a app-tests.log      # a second run
pnpm app:shot s-work shot.png 2>&1 | grep -E 'AGENT_URL =|did not answer|^screenshot' | tee -a app-tests.log
kill %1
```

Pass: each run says `test: bun server/fixture.ts at http://127.0.0.1:<port>`, the same port both times and not 4801,
and every test file reports `<n> passed, 0 failed`; `pnpm app:shot` builds for `AGENT_URL = "http://127.0.0.1:<the same
port>"` and does not stop with `the fixture did not answer`. A checkout with the shared port instead stops with
`test: http://127.0.0.1:4801 already answers (pid …)`.

The picture itself is written only once `pnpm app:shot` settles the agent's frozen clock first (the `clock settle`
step); before that it stops at `clock until state live.status == "live"` after the fixture answered.
