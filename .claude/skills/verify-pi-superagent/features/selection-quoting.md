# Quoting part of a reply

A person can quote the sentence that matters instead of the whole reply. Dragging across the words of a reply — or
double-clicking one word — raises a bar under that reply holding the selected words, a **Quote** button and a dismiss
cross (`SelectionQuote` in `app/app.contract`). The bar hangs under the reply rather than under the selection, because
iOS reports no selection rectangles and one anchor serves every host. Only a reply's prose is selectable: its verb rows,
its quote chips and a person's own bubble stay out of the selection, and the reply-wide **Quote reply** button remains
beside it for the whole message.

Pressing the bar keeps the selection it is about (`holdSelection` calls `preventDefault()` on `pointerdown`); without it
the press drops the caret, `selectionchange` empties, and the bar is gone before the press lands.

```sh
pnpm app:shot s-select quote.png "resize 1280x820" "tap conversation-1" "clock +100" \
  "tap \"text-3-0\" drag 120 0 from 1 10 mouse" "clock +100"
```

Pass: the run ends with `screenshot <path> · 1280×820 …`, the reply reads `Deploy` selected and a bar under it holds
`Deploy` with **Quote** and a cross.

```sh
pnpm app:shot s-select quoted.png "resize 1280x820" "tap conversation-1" "clock +100" \
  "tap \"text-3-0\" drag 120 0 from 1 10 mouse" "clock +100" "tap selection-use-3" "clock +100"
```

Pass: the composer holds `Quoted from Agent` over `Deploy` and the bar is gone.

Contract: `pnpm app:test app/app.test.contract` holds "selecting words in an agent reply offers exactly those words, and
Quote lands them in the composer", "a selection in the person's own message quotes under their name, and Dismiss leaves
the composer alone" and "a drag across two paragraphs of one reply quotes both of them, in order". The fixture scenario
`s-select` gives one word per paragraph so a press selects exactly that word.

Half not provable here: iOS and macOS report no selection rectangles and a finger's selection arrives through the
platform's own handles, so the bar's placement and the 44 px targets need a real device; `text` reports
`selectionchange` on web and macOS only (none on Linux).
