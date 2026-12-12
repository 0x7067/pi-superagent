# The app

How the web, macOS and iOS app behaves, screen by screen. [PRODUCT.md](../PRODUCT.md) says who it is for and
why; [DESIGN.md](../DESIGN.md) says how it looks.

Workspaces a person keeps, a compact technical console, and an editorial reading flow. What waits for a person leads;
everything else stays quiet and legible without competing for attention.

## Workspace and Sidebar

- A workspace holds a person's bots, their chats and one computer. The deployment's repository has one, and a person
  makes more of their own from the app (New workspace), which serve no repository and keep their settings (the spend
  ceiling and the mute) in the workspace. Until a person or its main bot names one, a person's first workspace is `My
  workspace` and later ones `Workspace 2`, `Workspace 3`: a number given once, when it is made, so the name never
  shifts and never reads like a command.
- A person writes in the workspace's main chat, whose bot works on the workspace's computer. A person may also start
  a chat of their own — a fresh conversation in
  the same session, with its own transcript, its own row in the list and a title the agent gives it after its first
  message — which is a place to put an unrelated question without mixing it into the main thread. It runs the same
  bot on the same computer.
  A message also offers one `Fork from here` action. It carries the history up to the message and opens a field for
  what to do differently, and the fork is a conversation of its own.
- A person manages each chat they started from its row: swiping the row reveals `Pin` (or `Unpin`) and `More`, and
  a long press (a right click on the web) or `More` opens the platform's own menu with `Rename`, `Picture`, `Share as
  template`, `Pin` or `Unpin`, `Hide from lists` or `Show in lists` (Grok Bot's words for archiving), and `Delete`.
  In `All bots`, a separate actions button opens the same menu without opening the chat. A long press on a chip pins or
  unpins its bot too. `Rename` is the platform's own alert with a field in it: the person's name wins over the
  agent's, and clearing it leaves the chat unnamed, so the agent names it again from the person's next message. `Pin`
  keeps a bot in `Pinned` and ranks it among the chips, in the order pinned; unpinning lets it go back to wherever its
  state places it. `Hide from lists` takes the bot out of every section: it is listed only under `All bots`, marked
  `Hidden`, still readable and still answering at its address, and `Show in lists` restores it. A bot both pinned and
  hidden is hidden: hiding wins over pinning, and showing it again restores its pinned place.
- `Delete` is the platform's own confirmation, naming the chat and its transcript, and it is the only way a chat
  goes: confirming stops whatever still runs for it — its turn, the messages queued behind it, the subagents it
  started — and then removes its durable rows, so the chat is gone for good, for the agent as much as for the person.
  A chat another conversation was forked from cannot be removed: that fork reads its history, and the refusal says so
  in the platform's own alert that only tells. The four actions belong to a chat a person started: the main chat
  carries none of them, because it belongs to the session, and a fork's own conversation belongs to the task that
  runs it.
- An unknown `/chat/<id>` opens the main chat.
- **Conversation first**: A phone opens into a conversation, not a list: Main's, or the bot last open. Above it a row
  of chips stands where a bar would: Main first, then the bots that matter now (three on a 390-point phone, one more
  for each 52 points wider), then `Menu`. The open bot is a dark pill with its mark and name (156 points at most), which
  opens its details; another is its mark in a circle with the one state it is in: a green dot waiting, a red dot
  failed, a grey dot a new result, a ring running. `Menu` carries `+N` for the bots that wait, failed or have a new
  result without a chip of their own. While work runs elsewhere, one line under the chips names it (`Rate limit and 2
  more working ›`) and opens `Menu` at `Working`. Swiping the conversation sideways pages to the next chip's bot.
- **Chip rules**: The chips are ranked in tiers: waiting (the oldest wait first), failed (newest first), a new result
  (newest first), running (the longest first), pinned (in the order pinned), then the bots opened most recently. An
  idle bot gets no chip of its own. The open bot always has one, in the last place when it ranks below the rest, and
  its pill carries no state mark. The chips re-rank when a state changes, never while a finger pages between them. A
  new result is a bot whose last line came after the person last opened it, kept on the device.
- **Menu**: `Menu` opens a sheet at half height that pulls up to full. Its header holds the workspace's name (which opens
  the switcher: the repository's workspace marked `Team`, the person's other workspaces with how much waits in each,
  `New workspace`, and `Disconnect device` when signed in with a stored device token), the ✎, which opens the one
  picker that starts a chat with a bot, creates a bot or a group chat, or imports a bot, and the gear. Beneath it, `Search bots and messages`, then the
  sections, each bot in the first that holds it and each section shown only while it holds one: `Needs you` (waiting,
  then failed), `Working` (with a subagent folded under the bot that started it), `Scheduled` (with its next run),
  `Pinned` and `Recent` (new results first, then the bots opened lately). Below the list, held in view however long
  it grows, the places a person goes: `All bots · N`, which pushes every bot A to Z, the hidden ones included, and
  shows only once there is a second bot; `Activity` (with how many are scheduled); `Library`; and `Screen` (the
  workspace's live browser, in a tab of its own). A phone's sheet puts them in one row of icons over names, without the counts. A wide window and macOS put these links above the bot list in a `300pt` sidebar beside the open
  conversation, with no chips; on wide web windows a leading sidebar toggle (and `Cmd+\` / `Ctrl+\`) folds it away for
  focus mode and persists across launches.
- **All bots** keeps the list alphabetical and filters names as the person types. A fork name also finds its parent,
  with the forks beneath it. This filter stays local to the list and leaves workspace search alone. A check marks
  the open conversation. Hidden bots remain available, and an empty search offers to show all bots again.
- **Settings**: The phone gear or the Settings row at the bottom of the sidebar opens a grouped list of 44-point rows of what the workspace is set up with (on a phone, a sheet
  at full height). On a wide window the settings and `All bots` are the sidebar's own destinations: the selected row
  stays highlighted while its page fills the detail column. Switching between them replaces the page, so
  `Chat` returns to the conversation in one step. Each row has what it holds at its trailing edge:
  `Computer` (`Computer settings`; `Devices` with their count), `Access` (`Connect apps` with the connected app, `Vault`, `Approval rules` with their count), then
  `Workspace settings` and `Display name`. `Approval rules` holds Auto Review on or off, and its Ask first and Allow
  automatically rules, where a change that lets more run without asking is confirmed first; a new rule asks for when
  (in the person's words) and the tool, with operation, target and contained text folded under `More conditions`.
  `Workspace settings` shows its two settings as controls, a daily spend limit and a dry run (`Turn on` / `Turn off`),
  each rewriting its line of the settings text, which stays editable below them. `Devices` lists every
  device signed in with a device token, each with `Revoke` after the platform's own confirmation, and `Connect another
  device`, which mints a one-time token with a 1-tap Copy button. `Replace primary bot` is in Main's details.
- **Unified Search**: A search field sits under the header of `Menu` and of the sidebar (`Cmd+K` / `Ctrl+K` focuses it
  from anywhere, with a quiet `⌘K` hint on wide windows; `Esc` clears it). Typing immediately filters the bots by
  title, issue or pull request number. Once the term has two characters, `250ms` after the last keystroke, full-text
  search runs across the main conversation and the person's own chats. Message matches render inline in
  the sidebar with bolded snippets; tapping a match opens its conversation, pages through history if needed, and
  scrolls directly to the matched message, highlighting it briefly.
- **Connection resilience**: Connecting says nothing. When an open connection drops, a single calm status pill
  (`Reconnecting…` with `Retry`) appears in the chip row on a phone and the conversation header on a wide window after a `1.5s` grace period so momentary network
  blips never flash; a terminal failure shows immediately. It appears once per window, never duplicated across panes.
- **Needs you and the deck**: What waits for the person leads `Menu` and the sidebar under `Needs you` and a count, and
  takes no space when nothing waits: a bot per row, its mark with a green dot and what it waits on (`Draft · Post in
  #releases`, `Asks: Close 4 stale issues?`), or a red dot and what went wrong. The row opens the conversation, where
  the calls it waits on stand as a deck above the composer: `● N waiting`, a page dot per call, the call's title, its
  draft and command in an inset, and its answers. The deck holds only the open conversation's calls; swiping it, or a
  dot, pages between them. A bot is failed while work of its own is stuck or its newest run ended without
  an answer (`The last run failed`), until a later run starts, from a new message or `Try again`; opening the chat
  leaves it there. A run the person stopped or reset is no failure.
- **Bot rows with their state only**: A healthy bot's row shows its mark, name and last line. A row shows a state only
  when it has one: a dot on its mark (green waiting, red failed, grey a new result), a ring while it runs, the time of
  its next scheduled run. Stopped work with no row of its own (a subagent's) keeps a `Failed` line under `Stopped
  work`.
- **Activity sheet**: `Activity`, from below the bot list, lists `Stuck`, `Working`, `Waiting` (with next-look
  time), and `Scheduled` jobs in plain words, hiding engine plumbing: a stuck task says what an update did to it and what
  brings it back: asking again, or restoring what runs that kind of work. A busy session never makes it jump: every row is
  one height whatever it says (the next-look time takes no more room than the words it follows), a row keeps its
  place while the work it stands for stays in its section and only moves when that work moves to another one, an
  update that changes nothing a person sees draws nothing, and a graph that empties for a moment does not blank the
  sheet — the empty line comes once the gap outlasts its grace. A scheduled row's long press (a right click on the
  web) opens the platform's own menu with `Pause instruction` (or `Resume instruction` on a paused row, which says
  `Paused` where its next time was) and `Cancel instruction`: each acts there and then, with no confirmation, because
  scheduling the instruction again undoes a cancel. A recurring row that has run folds its own `Recent runs (N)`
  under it: the routine's last 20 runs, newest first, each `Running`, `Succeeded` or `Failed` with its reason, and
  when it ran. The history belongs to the routine, so it stays under the row through each new occurrence, a pause and
  a change of time, and goes with a cancel.

## Conversation Header and Editorial Thread

- **Conversation header**: Holds the bot's picture and name and a `Details` button; either opens the chat's details panel. The header
  and the panel name no model, thinking level, tokens or cost: the person directs bots, not models, and the week's
  spend belongs to the workspace's settings.
- **Details panel** (Grok Bot's conversation details): closed by default, so a healthy chat gives it no room. On a
  wide window (`>= 1180pt`) it opens beside the chat, which narrows to make room, and the device remembers it open or
  closed and on which tab; on a narrower wide window it opens over the chat's trailing edge; on a phone it is a
  full-height sheet. Its top row holds `Share` (a bot of the person's own) and close; beneath them the bot's picture,
  name and label (`Add a label` while it has none), each changed in place on a bot of the person's own, and three
  tabs:
  - `Details`: the bot's `Routines`, the scheduled ones and those its webhook starts. A routine opens as a detail with
    its `Instruction`, `When to run`, its `Webhook` (`POST to`, which a tap copies, and the `Authorization` header that
    carries its key, which was shown once), `Pause routine` / `Resume routine`, `Delete routine` behind the platform's
    own confirmation, and its `Run history`.
  - `Library`: the pages and files this bot made, newest first.
  - `Computer`: a still of the bot's own screen, read every 5 s only while the tab shows and never waking the browser,
    with `Open computer` and `Teach a task`. On a wide web window signed in through the browser, `Open computer` shows the
    live screen over the chat once the bot's own screen is in front: it opens watching, `Take control` hands the person the mouse and keys, and `I'm done` hands it back and tells the
    bot, in the person's own message, to continue. `Teach a task` records a demonstration there, with its time,
    `Stop & save` and `Cancel`. A phone, the native app, a device-token sign-in and a group open the take-over
    page instead, which stays as their view and the fallback.
- **Secondary status strip**: Appears beneath the header only while a settings override is in force, saying which
  keys, who set it and since when.
- **Editorial Thread (one reading column, `680pt` at most)**:
  - The viewer's own turns (`You`) sit on the right in snug rounded speaker blocks (`surface.mine`, a quiet neutral wash),
    while teammates sit on the left along the reading spine (`surface.proof`), each headed by a 22pt monogram, display
    name, and quiet inline timestamp. A reply that quotes an earlier message carries the excerpt above its own
    words in quiet type on a hairline rule, under the quoted author's name, and never a bubble inside the bubble.
  - Queued messages appear in place in their speaker block (`You` on the right, teammates on the left) at `68%`
    opacity with a `Queued` pill.
  - Attached images render uncropped in natural proportions inside the speaker card; tapping any image opens a
    full-screen glass lightbox (`dialog`).
  - The agent writes open, spacious markdown prose directly on the page aligned to the exact same left reading spine
    as teammate card text, with no box, no repeated author header, and quiet 1-click `Copy` and `Quote reply`
    controls beneath each completed reply, as every speaker block offers `Quote reply` under its words. Centered time
    dividers appear across day changes or gaps over 15 minutes on turns that do not already carry an inline header
    timestamp.
  - When a bot hands the person its browser's screen (`browser_take_over`), the call shows what it asks them to do
    beside one filled `Take over` button; it stays in view when the turn folds its work. On a wide web window it opens
    the bot's live screen in the details panel's Computer tab with the person in control; elsewhere it opens the
    take-over page.
  - Reports from the agent's own background work render as one-line milestone callouts (linking a ready pull request,
    or showing a failure under the word `Failed`), and model-only time notes stay hidden.
  - Every message carries a quiet `⋯` that reveals the row belonging to it: its exact time, and `Fork from here`,
    which continues the work from that message rather than starting it over. A message that cannot be forked (a tool
    result shown alone, a tool call with no words of its own, a line the host wrote) reveals its time and offers no
    fork.
- **Inline Work Capsules**: Consecutive tool calls fold into one quiet grey caption on the reading spine:
  - While running, the caption morphs live with a small grey ring and the active step (`Running pnpm test… · step 4`).
  - Once settled, it summarizes what happened in plain human words (`Read 3 files, edited 2, ran tests`, or
    `Checked subagents, completed quiet check` for internal orchestration tools).
  - Expanded, it opens a proof inset of verb steps (showing the first six with `"Show all N calls"` on
    long groups); tapping a step reveals its monospace arguments, output, details and nested calls. A failed caption
    carries the word `Failed` in red and keeps the failed step visible in its proof inset even while closed. Worker/subagent message relays appear as quiet delivery lines unless they failed.
- **Failed turn**: A turn the run stopped ends in `Failed ·` and one plain line of what happened and what the person
  can do (`out of usage for now`, `the provider refused the workspace's key`), never the model's or provider's raw
  error, which stays one tap inside the turn. While the bot can take a message, a quiet `Try again` beside it sends
  the turn's words again.
- **Smart auto-scroll**: A conversation opens at its latest turn. Streaming text and new turns keep the bottom in
  view only when the reader is already near the end; scrolling up or jumping to a search match holds the reader's
  place and shows a floating glass `↓ Latest` pill.

## Floating Approval Card and Pill Composer

- Floating at the foot of the conversation above a bottom fade. Native views retain the shared `glassGroup`:
  - **Approval card**: Appears above the composer while a call of the conversation waits at the approvals gate: the
    operation, its inputs, the message a person may edit before it goes, a deadline for background work, and
    `Allow once` (filled accent), `Always allow` and `Deny`. A message's card names its filled button after what it
    does to the draft (`Post comment`, `Open pull request`, `Send email`), never a bare `Send` above the composer's. When several wait, a compact `1 of N` with `‹` `›`
    steppers lets the person browse them. Once a call is decided, here or from the sidebar, the card leaves and the
    call stays in the transcript where it was asked, stamped `Allowed`, `Denied`, or `Always allowed` with a
    `Rules` link to the Approval rules, where the saved rule can be taken back.
  - **Single-row composer**: One compact surface holding `+` (image attach), an auto-growing
    textarea, a microphone that records a voice note the Worker transcribes into the person's message, and `↑` Send, with removable thumbnail previews above the input row when images are attached. While the open chat's own turn is running and the composer is empty (no words, picture or quote), Send becomes Stop: the same circle, filled ink, with a square. Pressing it ends that turn at once and stops the subagents that chat started. It does not stop routines, schedules or triggers. The turn keeps its work and ends in a grey `Stopped`, not a red `Failed`, and offers no `Try again`. Each signed-in author gets their waiting messages back in that chat, one at a time as the composer clears. Saving the draft acknowledges that message. Messages without an attributable author stay queued. A delayed Stop names its generation and cannot end a replacement turn. Typing, attaching a picture or quoting a message turns Stop back into Send. Anyone in the chat can press it. Taking
    `Quote reply` on a message puts its author and first lines above the input row, in the same surface, with a
    dismiss control that leaves the draft intact; the quote travels with the reply as a marked excerpt above the
    person's words, and a quote with no words of its own cannot be sent. Images can be picked, pasted from the
    clipboard, or dragged and dropped. On desktop pointers `Enter` sends and `Shift+Enter` inserts a newline
    (`Cmd+Enter` / `Ctrl+Enter` also sends). Subtle haptics accompany Send, Copy, and Decision actions on supported
    devices.
  - **Above the keyboard**: The stack floats on whatever the keys leave, from the keyboard's height the platform
    reports rather than from the surface shrinking under it, so the composer and the field being typed in stay above
    the keys and the transcript's end stays visible above them. The space under the last message is the floating
    column's measured height plus that height, so when the keys go every distance returns to the one it had and the
    reader's place does not move. A window that changes without the keys — a rotation — keeps a reader who was at the
    end there, and never moves one who had scrolled up.
  - **Fork Field**: While a fork waits for its direction, the field takes the composer's place in the same stack: the
    message it forks in plain words, what should be different, `Cancel`, and one primary `Fork from here`, which
    confirms that the work carries on from that message. The primary action stays disabled until the direction has
    words, so a fork with none starts nothing.
