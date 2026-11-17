# A screenshot of the app

`pnpm app:shot` takes each picture of the Before and After pair a change to what a person sees needs (AGENTS.md,
`.pi/AGENTS.md`). It starts the fixed backend (`app/server/fixture.ts`), has it hold a scenario, opens the app as
Exact's agent does, waits for the session to be live and writes the picture. Needs nothing from the local Worker.

```sh
pnpm app:shot s-work shot.png 2>&1 | grep -E 'AGENT_URL =|did not answer|^op 1|^screenshot'
pnpm app:shot s-alpha chat.png "tap row-title-1" 2>&1 | grep -E '^op |^screenshot'
```

Pass: each run ends with `screenshot <path> · 420×900 …`, the file exists, and the first shows the repository's list
(Needs you, then Conversations) while the second shows Main chat. A broken wait stops at
`op 1/… clock until state live.status == "live" within 15000: live.status was "" … the clock frozen at 0 ms`.
