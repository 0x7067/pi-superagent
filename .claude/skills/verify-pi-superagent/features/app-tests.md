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
and reports `<n> passed, 0 failed`. Exact starts the backend empty for each test. The screenshot drive starts the
same backend on that port, stops it when done, and writes the requested image.

Whether the picture is written is [app-shot.md](app-shot.md)'s check.
