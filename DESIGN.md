# pi-superagent design

pi-superagent is a person's workspace of bots, for directing and inspecting their work. The design is called Claim and
Proof: whatever a bot says it did is followed by the evidence of it (the command, its output, the draft), so trusting a
bot costs one glance. What waits for a person sits at the top of the sidebar and is answered there, and a healthy
state takes no space.

## Color

Light, not lines. Surfaces differ by fill, not by borders: the sidebar on `surface.sidebar`, the chat on
`surface.page`, lifted cards on `surface.card`. The neutrals carry a slight green tint in both appearances. A hairline
(`line.hair`) is drawn only where a fill cannot separate two things, such as the rows inside the Waiting on you card
or a phone's grouped list. The workspace follows the system appearance.

- Green (`signal.wait`, `fill.accent`) marks only where a person acts: the waiting dot, Allow, Allow once, Send, and
  the primary action of a form or sheet. Allow in a sidebar row is green text on `signal.wait-soft`; Allow once and
  Send are filled `fill.accent` with `ink.on-accent`. Send stays `surface.chip` until there is something to send.
- Red (`signal.fail`) marks failure: the word Failed, and the line that says why an action did not go through.
- Everything else is greyscale text: `text.primary` for names and reading, `text.secondary` for captions and quiet
  buttons, `text.tertiary` for group labels and times. Each text token meets 4.5:1 on its ground.
- Running work is a small grey ring, not a tinted spinner, so green stays where a person acts.

## Depth and shape

Two shadows. `shadow.lift` lifts the three things a person acts on: the Waiting on you card, the approval card and the
composer, and also menus and popovers. `shadow.low` marks the selected tab of a segmented control. Nothing else casts
a shadow.

Corners nest, so an inner corner is tighter than the one around it: `radius.row` and `radius.control` (6) for rows and
small buttons, `radius.card` (10) for proof insets and callouts, `radius.sheet` (12) for grouped cards and the large
bot tile, `radius.float` (20) for the approval card, the composer, dialogs and message blocks, `radius.pill` for
buttons, chips and dots.

## Type

The platform typeface, with no font family set on the root. `Ioskeley Mono` only for code: commands, outputs, paths,
webhook addresses and keys.

- 13 for interface text on a wide window, 15 for reading text (17 on a phone).
- 11/600 `text.tertiary` for group labels (`Waiting on you`, `Bots`, `Forks`), in sentence case.
- 15/600 for the workspace name, 17/600 for an approval's title, 20 to 22/600 for screen titles; titles take a
  slightly negative letter-spacing.
- Touch targets are 44 points on a phone and 28 to 32 on a wide window.
- Transitions are short (140 to 200 ms, ease), and a running ring holds still under reduced motion.

## Screens

- The sidebar is 300 points wide on a wide window and the home screen on a phone. It holds the workspace name with
  New chat and `⋯`, search, the Waiting on you card, the bots, and a quiet foot with Connect apps and a line while
  background work runs.
- Waiting on you appears only while something waits: a green dot, the label and a count, then one lifted card with a
  row per call. Each row says what the bot would do in 13/600, which bot and what it would send beneath in
  `text.secondary`, and Allow and Deny when one tap can answer it. The words open the call in its chat.
- A healthy bot row shows only its mark and name. A row shows a state only when there is one, at its trailing edge:
  a green dot and Waiting, a grey ring while running, the time of its next scheduled run, or Failed.
- A bot's mark is a line pictogram (robot, fox, owl, octopus, bee, sprout, telescope, book, compass, wrench, palette,
  chart, and people for a group) drawn on a 16 grid with a 1.35 stroke in `text.secondary`, on a quiet `surface.chip`
  tile: 22 points in rows, 64 in the details panel. Marks take no colour tint and no monogram.
- The chat is one reading column, 680 points at most, under a header that holds only the bot's mark and name and `ⓘ`,
  with no rule under it. The bot's reply sits on the page with no box; the person's own messages sit on
  `surface.mine` and teammates' on `surface.proof`, at most 76% of the column.
- Proof sits in insets on `surface.proof` with `radius.card`: an opened work caption, the draft and command of an
  approval, a webhook. Closed, a reply's work is a grey caption of what was done; a failed step stays open in its
  inset under the word Failed.
- The approval card floats above the composer in the same column, both on `surface.card` with `shadow.lift` and
  `radius.float` on the web, and on the platform's glass in the native apps. A green dot and the state lead it, the
  title follows at 17/600, the draft and command sit in a proof inset, and Allow once is its only filled button.
- The details panel opens beside the chat on `surface.sidebar`, with the bot's large mark and three segmented tabs
  (Details, Library, Computer): a `surface.chip` track, the selected tab on `surface.card` with `shadow.low`.
- Use native navigation, sheets, menus and keyboard interaction on iOS and macOS.

## Sources

Workspace tokens live in `app/app.forma`, and the views that use them in `app/app.contract`.
