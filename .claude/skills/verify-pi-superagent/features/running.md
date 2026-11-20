# A running turn says what it is doing, and for how long

A turn in flight shows one quiet line under whatever words have streamed so far: the step in flight in the capsule's
own words, then the seconds this view has watched the turn run. With no step in flight it says `Working on it`. The
line updates in place, is not a live region, and holds its number while the connection is away.

```sh
pnpm app:shot s-toolrun run.png "tap conversation-1" "clock +1000"
pnpm app:shot s-stream stream.png "tap conversation-1" "clock +1000" "clock +1000"
```

Pass: the first ends with `screenshot <path> · …` and shows `Running shell make test… · 1s` in
`text.secondary` under the transcript, with no spinner and no second line. The second shows the streamed prose with
`Working on it · 2s` beneath it.

Contract: `pnpm app:test app/app.test.contract` holds that the line counts one second at a time under a named step,
that a turn with no step says `Working on it`, and that a network that goes away holds the number where it was and
resumes it where it stopped (`liveElapsed`) while the line stays with the turn. `pnpm vitest run
test/work-capsules.test.ts` holds that `activePhraseOf` names the step in flight without the capsule's step count.
