# A turn's work, folded behind its footer

`src/client/transcript-rows.ts` groups one person's input with every entry that answers it, up to the next input, and
marks the last row that stays readable as the turn's end. A turn that has finished folds the rows that are nothing but
work — tool requests and results with no words of their own — behind one footer line that says how long it took. Every
reply stays readable, and each reply's capsule stays one tap from its steps.

```sh
pnpm app:shot s-turn turn.png "tap conversation-1" "clock +2" "clock +200"
pnpm app:shot s-turn turn-open.png "tap conversation-1" "clock +2" "clock +200" "tap turn-toggle-5"
```

Pass: each run ends with `screenshot <path> · 420×900 …`, and the first shows both replies, the capsule `Read 1 file`,
and the line `Completed in 3m 0s` with a chevron and no price; the second shows `$0.0108` and `19,880 tokens` beneath
that line. A broken wait stops at `clock until state live.loaded == true … the clock frozen at 0 ms`.

Contract: `pnpm app:test app/app.test.contract` holds "a completed turn ends in one quiet line", the failed run whose
footer carries the failure with the model's words one tap inside, and the quiet check that folds to one summary label.
`pnpm app:test app/calls.test.contract` holds what a folded row keeps: a request with no words is one tap from its
capsule, and a still-open turn draws its rows as they arrive.
