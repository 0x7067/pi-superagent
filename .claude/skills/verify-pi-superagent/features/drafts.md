# A draft that survives the reload

What a person is writing lives on the session, keyed by the person, not in the page: `src/drafts.ts` stores it as one
document per person (`app.draft`), `src/session.ts` answers `draft.save` and `draft.clear`, and the snapshot carries the
person's own draft back. The composer writes it 800 ms after a change (`savingDraft` in `app/app.contract`), and the app
fills it back where the person left off — words, the quote they were answering, the conversation it belongs to, and the
images they attached, which are prepared into durable storage (`app:/data/uploads`) so the references outlive the page.
A draft whose image file is gone restores as the words it kept. Sending clears the draft and frees the image bytes.

```sh
pnpm app:shot s-draft draft.png "tap conversation-1" "clock +100"
```

Pass: the run ends with `screenshot <path> · 420×900 …`, and the composer holds `Half a thought about the deploy` with
the quote `Quoted from kim — The deploy needs a second look` above it and no image chip (the file the fixture names is
gone from the store, so the draft restores without it).

```sh
pnpm app:shot s-alpha sent.png "tap conversation-1" "clock +100" "type composer Send me, not save me" "clock +1000" \
  "clock settle" "tap send" 'clock until state live.entries.3.text == "Send me, not save me" within 15000' reload \
  "clock settle"
```

Pass: the run ends with `screenshot <path> · 420×900 …` and the composer is empty with Send disabled — the sent words do
not come back, and no quote chip is left above an empty field.

Contract: `pnpm app:test app/app.test.contract` holds "what a person was writing comes back after a reload", "a draft
keeps the quote and the conversation it was written in", "the session's own draft arrives without a file it no longer
holds" and "a sent message leaves no draft behind". `pnpm vitest run test/drafts.test.ts` holds the per-person keying and
the empty draft that leaves nothing behind.
