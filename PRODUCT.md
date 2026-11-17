# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

## Users

The few people a team allows to direct pi-superagent. They open the app between other work to see what waits for
them, talk to a session, and check running work. Teammates occasionally join a shared session under a display name,
read the conversation and send messages to it.

## Product Purpose

The app is the console of pi-superagent: the sessions list, one session's workspace (its conversations, the work
item, the proposals and the activity of running tasks), and the device-token sign-in. It succeeds when a person sees
what needs them, acts on it, and leaves.

## Positioning

The interface is judged by the attention it costs ([PHILOSOPHY.md](PHILOSOPHY.md)). It lists first what waits for a
person, and a healthy state takes no space.

## Operating Context

- One [Exact](https://github.com/expo/exact) app in `app/`: `app.contract` holds the screens, `app.ts` the data logic.
- The same contract builds for the web (served by the Worker behind Cloudflare Access), macOS and iOS.
- A session is shared: several people may be in it at once, each under a display name.
- Requests also arrive from GitHub and Slack; the app shows their work items and proposals.

## Capabilities and Constraints

- Three tabs, each with its own stack: Chats (the repository's list, then a conversation), Activity and Search. Sign
  in (device token), the name prompt, the list's error and "no repository" are plain screens before the tabs.
- A conversation holds the work item's links, the transcript with tool calls, the pinned decision and the composer.
- Every function, text and `testId` of the contract is fixed by the tests in `app/*.test.contract`.
- Navigation bars, the tab bar, lists, the search field, sheets and menus are the platform's: the contract writes a
  plain `header`, a `list` and a `tablist`, and each host draws its own (on iOS a large title, the Back button and the
  floating tab bar with Search apart; on the Mac and wide web the tabs lead the sidebar, then the list, then the
  conversation). The app measures no bar and pads for none. Surfaces of the app's own use Exact's materials: on macOS and iOS they
  are Apple's Liquid Glass, on the web and Linux a blur that approximates it.

## Brand Commitments

- Name: pi-superagent.
- Liquid Glass is the foundational material of the interface (decided 2026-11-14).
- The design direction is Bridge (decided 2026-11-14, below).
- Voice: short, plain statements; a failure is reported as a failure.

## Design Direction: Bridge

One chat per repository, and what waits for a person comes first. Everything else stays quiet until it needs them.

### Structure

- Every chat works in a repository. A session is a repository's session; a chat with no repository does not exist.
- A person writes in the repository's main chat. Work items branch from it, each as its own conversation, where a
  person may also write to the worker directly. Nothing else is a chat: as in dsh-superagent there is one main
  conversation and one per work item, and the app offers no way to start or fork another (decided 2026-11-17).
  A fork of a work item's message is work, not a chat: a person asks for it in the main conversation, and the item's
  worker carries it out — correcting the same item on its sandbox, branch and pull request (the default), or starting
  an item of its own with its own branch. The item a correction replaced says so in its links.
- A work item has an address of its own, the one its Copy link puts on the clipboard: `/w/42` for an issue and `/w/c2`
  for work asked for in the chat, at the app's address. It opens that item's conversation for anyone the app lets in,
  and says Copied for 2 seconds. An address no work item of the session answers opens the main chat, as a link to a
  conversation the app does not have. The address the app keeps for a conversation, `/chat/<id>`, still opens it.
- "Needs you" leads: one row per waiting thing, which says what waits in the words of whoever asked it. A worker's
  question and a proposal's plan lead as they were written, quoted and cut to two lines ("Should the retry apply to the
  deploy step only?"), with the item's name under them ("Billing bug · Issue #15", "Rate limit · proposed from issue
  #17"); a waiting review starts with a verb ("Review pull request #35"). A person answers without opening anything. It
  is the first section of the Chats list and absent when nothing waits. The section header
  carries the count above one ("Needs you · 12"); four rows show, and a row ("Show 8 more") opens the rest in place. A waiting thing is said once: its
  conversation is not listed again under Conversations (the main chat always is). The only orange on the screen is the dot
  that leads each waiting row.
- Conversations follow, ordered by who needs the person, then what failed (paused until a person writes again), then
  what is running or queued. Finished ones fold into "Done" with a count. A failed row says what it failed on, in the
  worker's own words, in place of its state ("The sandbox ran out of disk before the branch was pushed."), beside the
  red Failed. A row whose work item has requests its worker
  has not picked up yet says how many after its state, in place of the issue number so the count stays readable in the
  narrow column ("Running · 3 requests queued"): quiet, and only when there is at least one, so a healthy item takes no
  space.
- A decision is the top section of the composer's one glass surface (a hairline, then the composer): its title with the sub
  line under it, and the buttons, one filled and one plain. On a phone the sub line has its own full-width line and the
  buttons sit in a row below it, right-aligned; on a wide window title and sub stack at the left with the buttons at the
  right. Nothing runs until the person presses the
  filled one. "Not now" shrinks the box to one line (52pt) in 160ms and fades in "Put off. It stays under Needs you."
  with Undo (a text button with a 44pt target); a thin bar along the line's foot runs out over the 4 seconds Undo
  lasts, then the line collapses to nothing in 160ms (the decision stays under Needs you). "Start" collapses the box
  the same way at once. The transcript's end follows the box's height frame by frame, so nothing jumps.
- A proposal's decision leads with its plan and names the proposal under it ("Add a limiter to the API." over "Rate
  limit · proposed from issue #17. Nothing runs until you start it.").
- A worker's question is answered where it is asked, on the same phone and wide window layout: its decision's title is
  the question in the worker's own words, the item's name under it, then one line to answer in, with Send and Not now
  beside the field. Nothing is sent until the person writes, Send fills when they have, and Not now sits with the field
  rather than reading as an answer. Send puts the person's own words in that item's conversation, for that item's
  worker and no one else, where they show as their message, and the decision collapses as Start does; the main agent
  relays nothing. The box is taller for it: 168pt, the question over three lines, the item's name, and the 44pt field.
- Search finds the messages of the main chat that contain a term; a found message opens its conversation. Search starts 300 ms after the last keystroke once the term has two characters; the match is bold in
  the snippet. A result is three lines: the conversation's title, the snippet, then who wrote it and when (12pt, tertiary). Search is the third tab: its field is the platform's
  search field in the tab's header and the results are a list. A found message opens its conversation in the Chats tab.
- The tab bar is the platform's: Chats, Activity and Search, each a symbol and a label, every tab keeping its stack and
  its scroll. No tab carries a badge: running work is healthy and waits for nobody. A conversation pushed on the phone
  covers the tab bar. On a wide window pressing Chats again keeps the open conversation.
- The wide window's web sidebar folds: a plain fold control at the leading edge of the screen beside it (the first thing
  in the bar of every wide screen, a sidebar symbol saying which way the sidebar goes, 44 points) turns the platform's
  240-point sidebar into a 52-point strip of the three tab symbols alone, and back. The tab shown keeps its symbol and
  its meaning for assistive technology, the list and the conversation take the room in one reflow with nothing lost, and
  the fold is kept across visits as the device token is. A phone has no sidebar, and the Mac and the iPad keep the
  platform's sidebar and its own controls.
- A lost connection is the first row of the visible tab's list ("Offline. Reconnecting…" with Retry), and the first
  row of an open conversation's content. Connecting says nothing. While the first
  snapshot loads, the list shows as many placeholder rows under Needs you as the last visit had (kept on the
  device; none on a quiet day, so nothing jumps) and three row placeholders at the real 52-point pitch.
- The list's last section is one row, "Connect another device", with the caption "Creates a token to paste into the
  app" under it.
- Activity rows use Home's 52-point row and 32-point tile, with the same glyph the conversations list gives the work.
- One format for every instant: the time alone for today, otherwise the date and the time ("Nov 14, 2026 10:15 PM").
  The platform formats the date at the instant's own zone offset, so a daylight-saving change cannot move its day. Dividers, Activity, Search and the reveal use it. Every screen starts with the platform's navigation bar: the repository's name on Chats (without its owner on the phone, the full name on a wide window), and under it the session's own title, the work the agent named it for once its first request came (13pt, secondary, one line, absent until then),
  "Activity", "Search", and a conversation's title with the platform's Back.
- What no person said is never a bubble: a report from the agent's own work is one quiet line (icon, the work item's
  title, what happened; "Ready for review" links the pull request in ink with an underline; a failure is the same
  line in red with the x), and the time note the host adds for the model is not shown.
- Activity is the second tab, one list of pieces of work: each conversation with live tasks is one row, named as the
  conversations list names it ("Main chat", the work item's title, "Subagent: " and its label, "Triage"). The engine files a work
  item's run and a subagent's under the conversation that started them; the server tags each with the one it works
  for, so its row is the work's own. Sections, each only when it holds a row: Stuck (a task the running version cannot
  go on with, the reason in red), Working (a spinner at the row's end), Waiting, then Scheduled. A row's one line says
  what the work does now in plain words, from the step that runs ("Running a tool", "Thinking", "Opening the pull
  request") or what it waits for, with the next look ("Waiting for checks · next look 3:40 PM"). No engine name, task
  id or plumbing task (an anchor, held progress, a scheduled instruction asleep until due) is shown. There is no count
  line and no badge. Red is for what failed or is stuck. Tokens and cost are a quiet line under the end of a
  conversation's transcript, the one they were spent on, and appear in no other place.

### Transcript

- The agent writes plain prose with no name and no box. People are bubbles: the person on the right, teammates on
  the left under their name.
- An image a person attached is drawn in their bubble above its words, at 260 by 200 points, from the entry the
  transcript paged in: not a placeholder, not a link, and nothing to press. A message of one image alone is that
  picture in a bubble, with no text and no "(image)" line. An image waiting behind a running turn is drawn in its
  queued bubble, which stays at 60% opacity with the rest of it.
- Time is a centred divider before the first message and wherever more than ten minutes passed or the day changed
  (the date only when it is not today). A tap on a message shows its exact time under it, a second tap hides it
  (44pt tall on the phone). The row is brought into view clear of the composer, and tapping prose or a message never
  paints a ground behind it. There is no hover form: a tap is the one gesture on every device.
- A chat opens at its end: the transcript stays invisible until the first scroll to the end has run, then fades in.
  A streaming reply keeps its end in view as it grows and looks like a committed message: a quiet "Thinking…" line
  with a spinner until there is text, then the text alone, so committing changes nothing. A queued message is a sent
  bubble at 60% opacity, labelled "Queued" for assistive technology only. It sits after the last committed message
  and above the reply being written, the slot it commits to, so only its opacity changes. A work item's requests the
  worker has not picked up yet are queued messages too, in the order they arrived, under the name of whoever asked when
  that is not the person reading; the worker's running turn follows them, so the conversation itself says the worker is
  mid-work rather than between turns, with no status of its own.
- The space under the last message equals the measured height of what floats (decision and composer), in every state.
- The composer keeps focus while a message is sent (the field is read-only meanwhile, never disabled), has no
  square outline, and the bar takes a ring while the textarea itself holds focus (its own focus state, not one shared
  with other fields). Send fills the moment there is text or an image. The foot reads "<model> · thinking <level>" in mono 13pt on one line: a long model name ends in an ellipsis, the level never wraps and Send keeps its place.
- Attaching an image is one plain control at the left of the input row, the same height as it and inside the same one
  glass surface: a picture glyph, no label, no second bar, and the foot line is untouched. It opens the platform's
  picker (the photo library on a phone, a file dialog on the web). What is attached shows above the input as a row of
  small previews, each a 32pt thumbnail with the control that takes it away, and a refusal ("An image can be at most
  256 KB.") is one red line in its place. The message is sendable with words, with images, or with both; nothing about
  the composer's focus or its read-only state while sending changes.
- The header is the platform's navigation bar and holds the title only. The work item's Issue and Pull request links,
  and Copy link, are the first row of the transcript's content. A chat opens already at its end, with no travelling scroll.
- What arrives conditionally (the offline row, the Needs-you section, the work item's chips, a message's row, the
  decision's box, the transcript's first paint) fades in over 160ms; nothing pops.
- Machine work folds to one line ("Used 4 tools", a 44pt row on the phone). A failed step stays in place, as the same
  row, whether the fold is open or not (its output in two lines when folded); opening adds the other steps around
  it. Opening one at the end of the transcript scrolls its timeline into view. Open, the line is a timeline: each step with its command and the first line of its
  output, all mono 13pt on one 20pt line rhythm, the status label never wrapping under the command. A duration appears only when the Worker reports a real one.
- Consecutive calls are one line for all of them ("Used 9 tools"), not a line each: the agent's own words beside a
  call belong to it, and a message of its own between two calls (a reply, a person's message, a result without its
  request) ends the group. Open, a long group shows its first six calls and one more row, "Show all 9 calls", asks
  for the rest, so a group costs one line however many calls it holds. Every call opens to its own arguments, details
  and nested calls.
- A message handed to a worker is one quiet line ("Messaged worker, Free the runner's disk").

### Colour

- Ink on paper in light, paper on ink in dark. Structure comes from hairlines and three steps of grey.
- Orange has one meaning: this waits for you. It always sits beside words.
- Red has one meaning: this failed.
- The filled control is ink. A screen has at most one.
- The faintest grey used for text meets 4.5:1 against its ground in both themes.

### Type

- Interface: Geist, in weights 400, 500 and 600.
- Code and machine values (commands, output, ids, durations, tokens, cost): Ioskeley Mono. The composer's model and thinking level are mono 13pt secondary text.
- Six sizes only: 12, 13, 15, 17, 22, 28. On the phone, body text is 17 points; metadata is 13 and nothing is set below 12.

### Shape and material

- Four corner radii only: 8 (controls, tiles, chips), 12 (cards, the selected row), 20 (sheets, the composer), 999 (pills).
- One icon stroke width. Conversation icons say what the conversation is: a bubble for the chat, and GitHub's shapes
  for issue, branch and pull request.
- Glass belongs only to what floats above content: the platform's bars, and the pinned decision with the composer.
  Content never sits on glass, and glass never sits on glass.
- Touch targets are at least 44 points on the phone and 28 on wide windows. Text-bearing controls set a minimum height,
  never a fixed one, so large text sizes do not clip.
- The sign-in has one ink button: "Sign in again" on the web with a lapsed sign-in (the device token below it is a quiet
  field with a bordered "Save"), "Save token" in the native app. A refused token's message is red above the field.

## Evidence on Hand

- The contract and its tests in `app/`, and the fixture backend `app/server/fixture.ts`.
- No logo, illustration or photography exists; future work adds none without the owner.

## Product Principles

1. Take as little human attention as possible, and give as much value as possible.
2. What waits for a person comes first; a healthy state takes no space.
3. Prefer a default to a setting, and an attribute of an existing concept to a new concept.
4. Report honestly: unfinished is marked unfinished, a failure is a failure.
