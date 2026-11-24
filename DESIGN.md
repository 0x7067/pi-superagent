# pi-superagent design

pi-superagent is a person's workspace of bots, for directing and inspecting their work. The design is called Claim and
Proof: whatever a bot says it did is followed by the evidence of it (the command, its output, the draft), so trusting a
bot costs one glance. What waits for a person sits at the top of the sidebar and is answered there, and a healthy
state takes no space.

## Color

Light, not lines. Surfaces differ by fill, not by borders: the sidebar on `surface.sidebar`, the chat on
`surface.page`, lifted cards on `surface.card`. The neutrals carry a slight green tint in both appearances. A hairline
(`line.hair`) is drawn only where a fill cannot separate two things, such as the rows of a grouped list. The workspace follows the system appearance.

- Green (`signal.wait`, `fill.accent`) marks only where a person acts: the waiting dot, Allow, Allow once, Send, and
  the primary action of a form or sheet. Allow once and Send are filled `fill.accent` with `ink.on-accent`. Send stays `surface.chip` until there is something to send.
- Red (`signal.fail`) marks failure: a failed bot's dot and claim, the word Failed, and the line that says why an
  action did not go through.
- Everything else is greyscale text: `text.primary` for names and reading, `text.secondary` for captions and quiet
  buttons, `text.tertiary` for group labels and times. Each text token meets 4.5:1 on its ground.
- Running work is a small grey ring, not a tinted spinner, so green stays where a person acts.

## Depth and shape

Two shadows. `shadow.lift` lifts the two things a person acts on, the waiting deck and the composer, and also menus,
popovers and sheets. `shadow.low` marks the selected tab of a segmented control. Nothing else casts
a shadow.

Corners nest, so an inner corner is tighter than the one around it: `radius.row` and `radius.control` (6) for rows and
small buttons, `radius.card` (10) for proof insets and callouts, `radius.sheet` (12) for grouped cards and the large
bot tile, `radius.float` (20) for the approval card, the composer, dialogs and message blocks, `radius.pill` for
buttons, chips and dots.

## Type

The platform typeface, with no font family set on the root. `Ioskeley Mono` only for code: commands, outputs, paths,
webhook addresses and keys.

- 13 for interface text on a wide window, 15 for reading text (17 on a phone).
- 11/600 `text.tertiary` for group labels (`Bots`, `Work`, `Computer`, `Access`), in sentence case.
- 15/600 for the workspace name, 17/600 for an approval's title, 20 to 22/600 for screen titles; titles take a
  slightly negative letter-spacing.
- Touch targets are 44 points on a phone and 28 to 32 on a wide window.
- Transitions are short (140 to 200 ms, ease), and a running ring holds still under reduced motion.

## Screens

- A phone opens into a conversation under a row of 40-point chips on `surface.page`: Main first, the ranked bots,
  then `All`. The open bot is a `fill.ink` pill with its mark and name at 16/600, 156 points at most; another bot is
  its mark in a `surface.chip` circle with one state: a dot on its corner (`signal.wait` waiting, `signal.fail`
  failed, `text.tertiary` a new result) or a turning ring while it runs. `All`'s `+N` is a small badge on its corner.
  One quiet 13-point line under the chips names the work running elsewhere, and only while it runs.
- `All` is a sheet at medium and large detents, and on a wide window the same content is the 300-point sidebar. Its
  header holds the workspace's name with a chevron (24/700 in the sheet, 15/600 in the sidebar), a compose action and
  the gear; then the filled search field; then sections titled in 17/600 (12/600 in the sidebar) with a count in
  `text.tertiary`. A row is the bot's mark with its state dot, the name, a time at the trailing edge, and one line
  beneath that claims what it is doing or waits on, in `signal.fail` when it failed. A healthy, idle bot shows only
  its mark, name and last line. `All bots · N` ends the list as a row that pushes the A to Z list.
- Settings is a grouped list: 44-point rows on `surface.card` cards with `radius.card`, a group's label above in
  `text.tertiary`, each row its icon, its label and what it holds at the trailing edge in `text.tertiary`, then a
  chevron.
- The waiting deck sits above the composer: a green dot and `N waiting`, then a page dot per call, the call's title at
  17/600, its draft and command in a proof inset, and its answers; swiping the card pages through the calls.
- A bot's mark is a line pictogram (robot, fox, owl, octopus, bee, sprout, telescope, book, compass, wrench, palette,
  chart, and people for a group) drawn on a 16 grid with a 1.35 stroke in `text.secondary`, on a quiet `surface.chip`
  tile: 22 points in rows, 64 in the details panel. Marks take no colour tint and no monogram.
- The chat is one reading column, 680 points at most. On a wide window its header holds only the bot's mark and name,
  centred, and `ⓘ` at the trailing edge, with no rule under it; on a phone the chips are its header. The bot's reply sits on the page with no box; the person's own messages sit on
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

Workspace tokens live in `app/app.forma`, and the views that use them in `app/app.contract` and `app/screens/`
(`switcher.contract` for the chips, `home.contract` for `All` and the sidebar, `settings.contract` for Settings).
