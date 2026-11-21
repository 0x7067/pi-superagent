# Grok Bot reference, screen by screen

Research date: 2026-11-21. [The parity research](grok-bot-parity.md) records what Grok Bot can do; this document records
how it looks and reads to a person: every screen and sheet, its layout, its states, its exact words, and where each
fact comes from. Its purpose is to let pi-superagent match Grok Bot's flows, structure, information hierarchy and
terminology. It ends with a [terminology table](#terminology), a [screen map](#screen-map) in both directions, and the
[reference stills](#reference-stills).

## Sources and conventions

- **Docs** (`GB:<page>`): every page under `https://docs.x.ai/grok-bot/`, read through its `.md` variant, 32 pages,
  plus the two `https://docs.x.ai/x-subscription/grok-bot*` pages. The page list is `https://docs.x.ai/llms.txt`; every
  `/grok-bot/` link inside those pages points at one of them, so the read is closed.
- **Web**: `https://x.ai/bot` (`XB`), the launch post `https://x.ai/news/introducing-grok-bot` (`NEWS`), the 1.0 post
  `https://x.ai/news/grok-bot-1-0` (`NEWS1`), the marketplace `https://x.ai/bot/marketplace` (`MKT`) and six bot pages
  (`/bots/overheard`, `/bots/tradbot-2`, `/bots/echo`, `/bots/pitch-deck-coach`, `/bots/dr-eggbot-v2`,
  `/bots/tinkabot`), and four app catalog pages (`https://x.ai/bot/plugin/45893410` Gmail, `/674` Slack, `/404` Notion,
  `/512` Linear).
- **Stores**: App Store `https://apps.apple.com/us/app/id6794501026` (`AS`, five screenshots) and Google Play
  `https://play.google.com/store/apps/details?id=ai.x.grok.bot` (`GP`, six screenshots). Store screenshots are marketing
  renders of the phone app; what they show is marked **(store render)**.
- **Videos**: `V1` = Kevin Stratvert, "How to Use Grok Bot for Beginners", `https://www.youtube.com/watch?v=G6AwOYT-Gbw`
  (real desktop app, 9 minutes; times below are positions in the video); `V2` = RelBeg, "How to Use Grok Bot (Beginner
  Tutorial) Part 1", `https://www.youtube.com/watch?v=h16jJ3iNn-Q` (real desktop app, a sidebar of a power user). Two
  other videos (`EJcrqmQ2C2w`, `_WD6aoNwAlw`) showed slides and animations, not the app, and are not used. The app
  version in a video is unknown.
- Quoted words are Grok Bot's own, in **bold** or `code` as the source prints them. Anything inferred, not seen in a
  source, is marked **UNVERIFIED**.

## The frame: three panes on desktop, a push stack on the phone

- **Desktop** (V1 2:20–4:40, [desktop-three-pane.jpg](grok-bot-reference/desktop-three-pane.jpg)): a left sidebar (the
  roster), the open chat in the middle, and a right-hand panel with the open Bot's details. The chat's header is a
  centered pill with the Bot's picture and name; clicking the name opens the details (**View conversation details**,
  GB:settings-and-notifications#per-bot-settings). The right panel's top row holds a share button and a close button
  (V1 2:20). `Cmd/Ctrl+B` collapses the sidebar to icons (**Compact sidebar**); `Cmd+Shift+I` (macOS) toggles the
  details (**Conversation details**) (GB:chat-and-collaboration#keyboard-shortcuts).
- **Phone** (GB:mobile, GP screenshots 2–6): home is the Bot list; a chat pushes full screen with a back chevron, a
  pill with the Bot's picture and name, and `⋯`; tapping the name opens the Bot's **profile** (the phone's name for the
  details). Settings open from the avatar at the top left.
- **What leads.** The roster is the home; attention shows on each Bot's row (**Needs attention**, **Unread activity**,
  working or typing, GB:settings-and-notifications#understand-attention-states), not in a separate inbox. There is no
  "needs you" section anywhere in the docs or videos.
- **Thin client.** "The desktop and mobile apps are thin clients for chat, review, and approvals"
  (GB:teams-and-enterprises#how-grok-bot-is-built). Settings are a dialog, not a page per topic; apps are not in
  settings ("Apps aren't in settings. Open **Connect apps** in the sidebar", GB:settings-and-notifications#connected-apps).

## 1. Sign-in and onboarding

Source: GB:get-started, GB:mobile#sign-in-and-set-up, GB:troubleshooting#the-computer-is-still-setting-up,
GB:bots#your-primary-bot, AS screenshot 1, GP screenshot 1.

| Step           | Desktop                                                                                                        | Phone                                                                                                                                                                                      | Exact words                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Welcome        | A welcome screen with **Sign in**; sign-in finishes in the browser                                             | iPhone: **Continue with Google**, **Sign in with Apple**, **Continue with email**, or **Continue as** an X/Grok account (**Other options**); Android: **Log In or Sign Up** in the browser | Store render: "Grok Bot" / "Your team of always-on Bots that finish the work." with **Log in** and **Sign up** (AS 1, GP 1) |
| Two-factor     | —                                                                                                              | **Enter your verification code**, or **Use the browser instead**                                                                                                                           | GB:mobile                                                                                                                   |
| Access         | An access screen when the plan lacks Grok Bot: **Link Grok Account**, **Start Trial**, paywall                 | Paywall screen with plans; **Link Grok Account** then **Finished Linking? Refresh My Status**                                                                                              | GB:get-started#2-sign-in, GB:faq#is-there-a-free-trial                                                                      |
| Privacy gate   | "the app asks you to switch to Privacy Mode first"                                                             | same                                                                                                                                                                                       | GB:get-started#2-sign-in                                                                                                    |
| Tour           | "After a short intro"                                                                                          | "New users can complete the first-run tour, choose a first Bot, and wait while the shared computer is set up"                                                                              | GB:get-started#3-meet-your-first-bot, GB:mobile                                                                             |
| Computer setup | **Setting up your Grok Bot…**                                                                                  | **Starting your computer…** on the home screen                                                                                                                                             | GB:troubleshooting#the-computer-is-still-setting-up                                                                         |
| Notifications  | —                                                                                                              | The app "ask[s] for notification permission during first run"                                                                                                                              | GB:settings-and-notifications#control-notifications                                                                         |
| First Bot      | "the app sets up your first Bot, named **Grok Bot**, and opens a chat with it"                                 | the same Bot                                                                                                                                                                               | GB:get-started#3-meet-your-first-bot                                                                                        |
| No primary Bot | **Introducing your primary Bot**: **Create primary Bot**, or **Choose an existing Bot** → select → **Confirm** | —                                                                                                                                                                                          | GB:bots#your-primary-bot                                                                                                    |
| Existing users | —                                                                                                              | "go directly to their synced Bot list"                                                                                                                                                     | GB:mobile                                                                                                                   |

The first chat is opened by the Bot, not by a blank composer: in V1 (2:00) a new Bot writes first ("Hi David, I'm New
Bot. I'm ready to take something off your plate, so let's figure out where I'll be most useful.") and asks with a
choice card **What do you mainly want me for?**; for another Bot (V1 4:40) the card is **What should I help with
most?** with **A Email & inbox**, **B Calendar & scheduling**, **C Coding / GitHub**, **D Research & writing**, **E
Something else** and **Type your own answer**. The wording is the model's, so it varies (**UNVERIFIED** as a fixed
script).

The docs' **Get started** page then points at three steps (GB:get-started#whats-next): "1. An assistant — Finds
information and drafts work in your apps 2. A Bot with a job — Takes over a task you keep repeating 3. A team of Bots —
Works together toward a bigger goal".

## 2. The sidebar (roster)

Sources: GB:bots#organize-your-roster, GB:get-started, GB:settings-and-notifications, GB:initiative, V1, V2,
[sidebar-roster.jpg](grok-bot-reference/sidebar-roster.jpg), [new-bot-menu.jpg](grok-bot-reference/new-bot-menu.jpg),
[handoff-lines.jpg](grok-bot-reference/handoff-lines.jpg).

**Layout, top to bottom (desktop, V1 and V2):**

1. A search button and a **+** button at the top right of the sidebar (V1 1:20).
2. Pinned Bots. V2 shows a pinned Bot as a large tile (picture over its name, "Blade Carver") above the list; the phone
   home shows pinned Bots as a row of large round pictures with names under them (GP 5: "Chief of Staff", "EA", "Inbox
   Manager") (store render). The docs say only "**Pin** active Bots to keep them at the top of the sidebar".
3. The list. Each row: the Bot's picture (a colored shape with two eyes), its **name**, its **label** as a grey chip
   ("Support Rep v2", "Inbox Watcher", "Bookkeeper", V1 2:20), the time of the last message at the right ("10:56 AM",
   "Monday", "Sunday", V2), and one line of the last message ("Gmail's connected. I'm reading t…"). A group chat's row
   shows its members' pictures stacked with **+2** (V2) and the members' names as its title (V1 8:20: "David DeWinter,
   Glaze, Dough, Eagle Eye").
4. Row marks: the primary Bot wears a star badge on its picture ("Your primary Bot, marked with a star in the sidebar",
   GB:initiative; orange star in V1 2:20 and GP 5); a blue dot marks unread activity (V1, V2); a green dot on the
   picture marked the Bot that was working (V1 2:20, **UNVERIFIED** as the working mark).
5. Sections, when the person made some ("Group Bots by project, client, or business with sections", GB:bots).
6. **Hidden Bots** with its count at the right ("Hidden Bots 13", V2), at the bottom of the list.
7. The account avatar (initials "DD") and **Connect apps** at the foot of the sidebar (V1 7:20). The docs call **Connect
   apps** "in the sidebar" and refer to "the connected count next to the title" (GB:skills-routines-and-automations).

**The + button.** Desktop opens a "To:" picker in the chat area: **To: Start a chat with…**, then **Create new Bot**,
**Create group chat**, and every Bot by picture and name (V1 1:20). On a team it is a menu with **Create a Bot** and
**Browse Team Bots** (GB:get-started). `Cmd/Ctrl+N` is **New Bot**; `Cmd/Ctrl+Shift+N` is **New group chat**. Phone:
"**+** control on the home screen to choose **New Bot** or **New Group Chat**" (GB:mobile).

**A Bot's menu (right-click on desktop):** **Rename Bot** (also a double-click on the name), **Move to new section** /
**Move to**, **Hide from sidebar**, **Delete**, **Replace with different Bot** (on the primary Bot), mark read or unread
("Use the Bot menu to mark a conversation read or unread manually"). Groups: **Rename chat**. Phone: **Replace Primary
Bot…**, **Share as Template**, **Duplicate** (iPhone), **Unhide** in the hidden list, and **Show Hidden Bots** when every
Bot is hidden. Sources: GB:bots, GB:chat-and-collaboration#start-a-group-chat, GB:settings-and-notifications.

**Rules the docs state:** "Hidden Bots stay active and keep their history"; hiding does not pause routines; "Sections
sync between desktop and iOS"; "A Team Bot can't be your primary Bot"; an admin's **Auto-add** puts Team Bots in a
sidebar that "can't hide it" (GB:teams-and-enterprises#manage-bots).

## 3. Create New Bot

Sources: GB:bots#create-a-bot, GP 2 (store render), V1 1:20–2:00.

- Desktop: **Create New Bot**: "type a name, pick a shape and color for its picture, and choose **Create**". Grok Bot
  then opens the chat with the new Bot.
- Phone (GP 2): a sheet with **×**, the title **Create New Bot**, a large preview of the picture, the name field
  ("Personal Shopper"), eight shapes, twelve colors, and a full-width **Create**.
- Changing the picture later (V1 1:40, GB:bots#change-a-bots-name-picture-and-label): tabs **Bot** (shape and color),
  **Generate** ("Describe the picture, choose **Generate**, then choose **Set avatar**"), **Upload** ("Drag in an image or
  choose **Browse files** … smaller than 25 MB"), and **Reset** (V1). Phone: **Shape**, **Generate**, **Upload** with
  **Choose from Photos** / **Take Photo**.
- The job is given in chat, not in a form: "Personal Bots no longer have a description or a **Bot settings** page; to
  change what a Bot does, tell it in chat" (GB:bots#edit-a-bot).

## 4. A Bot's chat

Sources: GB:chat-and-collaboration, GB:files-and-results, GB:how-grok-bot-works, GB:vault, GB:approvals-security-and-privacy,
V1, V2, AS 2–5, GP 3 and 6.

### Header

Centered pill with picture and name (V1, AS 2). Desktop: clicking it opens the details in the right-hand panel; phone:
it opens the profile. The phone's header also has `⋯` (AS 2). There is no model picker anywhere: "Grok Bot manages
model selection, so there is no model picker" (GB:settings-and-notifications#bot); "Grok Bot does not show the
underlying model for a request" (GB:faq#can-i-pick-the-model).

### Transcript

- Bot messages are grey rounded bubbles on the left; the person's messages are on the right, filled with the Bot's color
  (purple for Dough, red for Eagle Eye in V1 3:40–5:40; black in the store renders). **Settings → General → Appearance →
  Accent**: "colors your 1:1 Bot messages and cards with each Bot's color (**Bot color**, the default) or keeps them
  **Black**".
- Date dividers: "Today 8:00 AM", "Yesterday 4:17 PM" (AS 2, V1 4:40).
- Hover actions on a message (V1, V2): a reaction button, **Reply**, and **More message actions** (`⋯`), which holds
  **Copy request ID**, **Download** / **Download all**, **Copy** for an image (GB:troubleshooting#before-contacting-support,
  GB:files-and-results).
- Bot-to-Bot traffic shows as one quiet right-aligned line: **Messaged** ⬢ _Bot_ when this Bot sent work, **Message
  from** ⬢ _Bot_ when it received some (V2, [handoff-lines.jpg](grok-bot-reference/handoff-lines.jpg)). "You can see the
  handoff in the conversation" (GB:chat-and-collaboration#let-bots-hand-work-off).
- Work in progress is one line under the last message: the Bot's picture and **Making progress** (V1 2:20). The docs:
  "The transcript shows tool activity, computer use, created files, questions, approval requests, and voice memos
  alongside normal messages"; "The chat shows each step as the Bot works, from your message to its reply"
  (GB:how-grok-bot-works#5-it-logs-the-expense-and-reports-back). How a tool step expands is **UNVERIFIED**: no video
  frame shows an expanded step list.
- Events the Bot made appear as small lines: "Created routine ⓘ Catering order watch" (V1 3:00). Memory saves show as
  **Saved to memory** (XB render), and the docs say "It often mentions a save in its reply, but not every save shows up in
  the chat" (GB:bots#when-a-bot-saves-something).

### Cards in the transcript

| Card                     | What it shows                                                                                                                                                        | Its words                                                                                                                                                                                                                                                                  | Source                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Question                 | A question with lettered options and a free field; after an answer, the chosen option with a check                                                                   | **Type your own answer**; dismiss **×**                                                                                                                                                                                                                                    | V1 2:20, 4:40; [question-and-connect-card.jpg](grok-bot-reference/question-and-connect-card.jpg)                               |
| Connect (app)            | App icon, name, one line, "30 tools", and a state                                                                                                                    | **Connect**, **Added**, **Reopen**, **Retry**, **Try again**, "**Still signing in to**", **Finish setting up**; phone: **Connect on your computer**, "Ask your IT admin to approve Grok Bot, then connect again"                                                           | V1 2:20; GB:computer-and-apps#connect-an-app; GB:troubleshooting#a-plugin-will-not-install-or-authenticate                     |
| App connected (inline)   | Store render: "Google Calendar ✓ Connected" with **Manage**                                                                                                          | **Manage**                                                                                                                                                                                                                                                                 | AS 3 (store render)                                                                                                            |
| Draft (email, Slack)     | From, In reply to, To, Cc, Subject, editable body, attached files; header **Needs approval**                                                                         | **Send** / **Send email** / **Send message** (Slack, desktop) / **Discard**; menu **Disable drafts for Bot**; store render adds **Manage Rules** and **Save Draft**; error "`Couldn't save. Try again.`" with **Retry**                                                    | GB:chat-and-collaboration#review-a-draft-before-it-is-sent; V1 3:20; AS 5; [draft-card.jpg](grok-bot-reference/draft-card.jpg) |
| Sent draft               | Collapsed: "Reply ● Sent", "Sent to AdeleV@… — "Re: Donut Order""                                                                                                    | **Sent**                                                                                                                                                                                                                                                                   | V1 4:00                                                                                                                        |
| Approval                 | The operation and its inputs; a warning such as **This can't be undone**, **This changes sign-in or security settings**, **This shares your data outside this chat** | See [section 9](#9-auto-review-approval-cards-and-custom-rules)                                                                                                                                                                                                            | GB:approvals-security-and-privacy#review-an-action                                                                             |
| Secure Form              | One form per step, naming the site                                                                                                                                   | "Never shown to your Bot. Filled directly to example.com."; checkbox **Securely save to Bot's vault**; after: **Filled into the page. Secret values were never shown to your Bot.** or **Could not fill into the page**                                                    | GB:vault#secure-forms                                                                                                          |
| Secure secret card       | A masked field                                                                                                                                                       | **Save securely** → **Saved**, **Saved securely and kept private**; footer **Stored securely, never shown to your Bot**; error **The secret was not saved. Try again.**                                                                                                    | GB:vault#api-keys-and-other-secrets                                                                                            |
| 1Password request        | Names the website                                                                                                                                                    | **Review in 1Password**                                                                                                                                                                                                                                                    | GB:computer-and-apps#connect-1password                                                                                         |
| Computer handoff         | A **Computer** card marked **Action needed**                                                                                                                         | **Take over**; **Open computer** then **Take control**; **I'm done**                                                                                                                                                                                                       | GB:troubleshooting#a-website-keeps-asking-for-login; GB:vault#how-a-bot-uses-vault                                             |
| Device permission        | "**Grok Bot needs permission** card with the app and the phone"                                                                                                      | **Allow**, **Open Settings**                                                                                                                                                                                                                                               | GB:mobile#allow-an-app                                                                                                         |
| Local command            | "**Allow Grok Bot and all Bots to run commands on your local computer?**"                                                                                            | **Always allow**, **Allow once**, **Never**, **Deny once** (Esc)                                                                                                                                                                                                           | GB:approvals-security-and-privacy#control-access-to-your-local-computer                                                        |
| Page                     | Title and **Open**; a replaced card says **Updated below**                                                                                                           | **Open**, **Updated below**                                                                                                                                                                                                                                                | GB:files-and-results#pages                                                                                                     |
| File, image, link, video | A card; opens a preview or a full-screen viewer                                                                                                                      | **Copy image**, **Save image…**, **Save video…**; phone **Forward**, **Share**, **Save**, **Save to Photos**                                                                                                                                                               | GB:files-and-results                                                                                                           |
| Cloud Agent              | A run's card with its files                                                                                                                                          | **Done**, **Error**, **Expired**, **View PR**, **Open in Cursor**, **Retry**                                                                                                                                                                                               | GB:files-and-results#results-from-cloud-agents                                                                                 |
| Template                 | The Bot's template after **Share → Create a copy**                                                                                                                   | **Publish**, **Copy link**                                                                                                                                                                                                                                                 | GB:bots#share-a-bot                                                                                                            |
| Voice memo               | A playable memo                                                                                                                                                      | **Play voice memo**, **Pause voice memo**, expand for the transcript                                                                                                                                                                                                       | GB:chat-and-collaboration#play-a-voice-memo                                                                                    |
| Voice chat               | After a call: "a **Voice chat** card with the call's length"                                                                                                         | **How was the call?** → **Good** / **Bad**                                                                                                                                                                                                                                 | GB:chat-and-collaboration#start-a-voice-chat                                                                                   |
| Phone call               | Status and live transcript                                                                                                                                           | **Accept** / **Decline** terms; **Call** / **Cancel**; **End call**; **Take over** → **Connecting you…** → **Transferred to you**; **Your answer** + **Send** / **Skip**; **Ended**; **Call actions** → **Copy transcript**, **Export transcript**, **Download recording** | GB:chat-and-collaboration#have-a-bot-make-a-phone-call                                                                         |
| Products and orders      | Product cards and an order card                                                                                                                                      | **Why it fits**, **Where to buy**, **Buy now**, **Out of stock**, **Notify me**; **Ship to**, **Pay with**, **Total**, **Gift**, **Paid with**, **Pay**, **Pay another way**, **Deny**, **Cancel**                                                                         | GB:chat-and-collaboration#shop-with-a-bot; GB:vault#pay-for-things                                                             |
| Suggestion               | A Bot proposes a change to how it works                                                                                                                              | "Suggestion from Account Manager / Default Acme renewals to annual?" with **Update** / **Not now**                                                                                                                                                                         | XB (render)                                                                                                                    |
| Block notice             | Above the composer                                                                                                                                                   | **Blocked by your organization's policy**, **Edit**, **Reset** → **Reset this conversation?**                                                                                                                                                                              | GB:inference-hooks#what-members-see; GB:bots#what-resets-or-deletes-memory                                                     |

### Composer

- Desktop (V1 8:20): **+** (attach) at the left, the field, a microphone (**Start voice input**, `Cmd/Ctrl+D`), and a
  round waveform button (**Start voice chat**, shown "only when the composer is empty"). The placeholder names the
  recipients: "Message David DeWinter, Glaze, Dough, Eagle Eye" in a group (V1 8:20); "Ask Chief of staff" in the phone
  renders (AS 2–5, GP 3) (store render; the desktop 1:1 placeholder is **UNVERIFIED**).
- `@` attaches a Bot, group, routine or app to the message ("Mention a Bot, group, routine, or app with `@`"), and
  **1Password** ("type **@** in the message box and choose **1Password**"); `@everyone` in groups.
- Attachments: up to 20 per message; images 25 MB each, 200 MB per message; documents 250 MB; video 1 GB. "If a file
  is over its limit, the composer says it is too large and leaves it out" (GB:files-and-results#attach-files).
- "Send another instruction while work is in progress"; "A direct message from you takes priority over background work
  and can redirect the current turn"; "Send a direct “Stop now” message" (GB:chat-and-collaboration). There is no stop
  button in the docs.
- Phone: "Drafts are saved per conversation"; **Select Text** → **Add to Chat** quotes a selection; **Start dictation**;
  the share sheet sends to a Bot with **To:**, **Add a note**, **Send** (GB:mobile#message-a-bot).
- Above the composer: errors under **Notifications** (dismiss one or clear the list, **Copy request ID**,
  GB:settings-and-notifications#handle-in-app-errors); the usage banner with **Use Reset** / **Invite a Friend**
  (GB:settings-and-notifications#use-a-usage-limit-reset); **Review Usage** on a usage warning.

## 5. The right-hand panel: conversation details

Sources: V1 2:20–4:40 ([bot-details-panel.jpg](grok-bot-reference/bot-details-panel.jpg)), GB:skills-routines-and-automations#manage-routines,
GB:files-and-results#find-a-page-later, GB:meetings, GB:create-a-team-bot, GB:settings-and-notifications#per-bot-settings.

- Top: share (**Share** → **Create a copy**, later **View template details**, **Update template**, **Delete Template**)
  and close.
- The Bot's picture (click to change it), its **name** (click to edit), and its label (**Add a label** when empty).
- Tabs: **Details** | **Library** | **Computer** (V1 2:20).
- **Details**: **Routines**, each row "the routine's name and when it runs, or **Paused**" with a switch (V1 3:40:
  "Catering order watch / Every hour on weekdays, 7:20 AM–…"); empty: "Routines are recurring tasks this Bot runs on a
  schedule. Ask it in chat to set one up." (V1 2:20; the docs print **Ask in chat to set a routine**). Meetings:
  **Upcoming** with a countdown or **Taking notes**, **Suggested** → **Add to meeting**.
- **Library**: see [section 11](#11-pages-and-the-library).
- **Computer**: the Bot's live screen as a preview with the caption "Dough's screen" (V1 4:40). "Click the computer
  preview in the right-hand panel of a conversation to open the computer" (GB:computer-and-apps#watch-computer-work).
- Phone profile: **Edit** (**Name**, **Title**, **Avatar**), **Notifications** ("Get notified when this Bot finishes or
  is waiting for you"), **Routines** with **Add routine**, **Library** (GB:mobile).
- Team Bot (owner or Manager): **Plugins**, **Secrets**, **Skills**, **Files**, **About**, **Setup → Service accounts**,
  **Review learnings** → **Knowledge** (**To review**, **Approve**/**Reject**, **Recently learned**), **Bring to your
  team's Slack**, and a wrench for **Manage** (GB:create-a-team-bot).

## 6. The computer view and Take over

Sources: GB:computer-and-apps, GB:vault#how-a-bot-uses-vault, GB:approvals-security-and-privacy, GB:skills-routines-and-automations#teach-a-workflow-by-demonstration,
GB:mobile#review-the-computer, XB, V1 5:00–5:40 ([teach-banner.jpg](grok-bot-reference/teach-banner.jpg)).

- **Where it lives.** A preview in the right-hand panel's **Computer** tab; clicking it opens the computer over the app
  window (V1 5:00 shows the screen filling the window with a collapse control at the top right). "You can leave the
  preview while work continues."
- **What it shows.** "clicks, typing, navigation, and current status". Each Bot has its own screen ("Each Bot gets its
  own screen on the shared computer"; "one Bot can run only one computer-use task on its screen at a time").
- **Take over.** From the chat card: **Take over**; from the computer: **Take control**; when done: **I'm done**, "then
  tell the Bot to continue". The marketing render labels the state **You're in control** next to **Working** (XB). The
  reasons the Bot hands over: "Single sign-on or a passkey", "A CAPTCHA it couldn't get past", "An approval on another
  device or a QR code", "A bank card verification", "A site that explicitly requires a human".
- **Teach a task.** "Open a one-to-one Bot conversation and its computer view. Choose **Teach a task**." While it
  records, a banner reads "Dough is watching and learning" with a red stop button and a timer ("0:05") and a close
  **×** (V1 5:20); XB's render: "Weekly Reporting is watching and learning / Teach a task 0:00". After the recording, the
  chat gets the person's message "The recording is finished. Learn the task from it." with a chip **Learn from
  demonstration** (V1 5:40), and the Bot answers with what it understood and updates or drafts the skill.
- **States.** **Reconnecting**, **Couldn't Reach Grok Bot's Computer** with **Retry**, **Unreachable** on the
  computer's card "while chat still works" (GB:troubleshooting#the-computer-cannot-be-reached).
- **Phone.** "Watch browser or desktop work", "Take over for a password, two-factor code, or CAPTCHA", "Inspect the
  current screen", "Hand control back with **I'm done**". "Updating and recovering the computer aren't available on
  mobile."

## 7. Connect apps

Sources: GB:computer-and-apps#connect-an-app, GB:settings-and-notifications#connected-apps, GB:skills-routines-and-automations#save-a-skill,
GB:troubleshooting#a-plugin-will-not-install-or-authenticate, GB:deep-links, GP 4 (store render), plugin pages.

- **Entry.** **Connect apps** in the sidebar (`Cmd/Ctrl+Shift+M`), an in-chat **Connect** card, or on the phone the
  avatar → **Connect apps**. It is a catalog, not a settings pane.
- **Catalog** (GP 4): back, title **Plugins**, **Search plugins** with a filter button, **Featured** with **View all**,
  rows of icon, name, one line ("Search, read, draft, and manage email") and **Add** or **✓ Added**; **Team plugins**;
  a **Password Managers** shelf (1Password); **Bot templates** opens the template gallery on x.ai.
- **Installed.** "Select the connected count next to the title to manage installed apps and private skills"; installed
  apps list under **Installed**; "individual app tools can be enabled or disabled"; **Private skills** are enabled per
  Bot there.
- **An app's page.** **Add**, then **Authorize** / **Authenticate** in the browser; **Accounts** with **Add Another
  Account** and a label ("work or personal"; phone: **Add account**); **Disconnect**; **Remove**; **Share** (copies the
  plugin link); **Connect team** for team setups.
- **States.** **Added** ("means the app is installed, not that you are signed in"), **Needs auth**, **Disconnected**,
  **Connected**, **Disabled by team admin**, **Reconnect**, **Reconnect required** (1Password).
- **Custom connector.** "**Add a custom connector** at the bottom of **Connect apps**": **Name**, **Type** → **Remote
  HTTPS** (**Server URL**, optional **HTTP headers**, OAuth **Client ID**, then **Client Secret**) or **Command**
  (**Command**, **Arguments**); **Add plugin**.
- **Email.** **Connect apps → Email**: **Email address**, **Choose a name**, **Create address**; afterwards the address
  with a copy button (GB:computer-and-apps#give-your-bots-an-email-address).
- **Phone's own apps.** **Settings → Connect apps → iPhone/Android** next to **All**: **This iPhone** / **This device**
  with **Allow**, **Allowed**, **Denied** → **Open Settings** (GB:mobile#allow-an-app).
- **Web catalog page** (`https://x.ai/bot/plugin/45893410`): "Gmail for Grok Bot / by Grok Bot / Search, read, draft,
  and manage email." with **Add to Grok Bot** (a `grokbot://app/v1/plugin/add?id=` link) and "Don't have Grok Bot?
  Download".

## 8. Vault and Secure Form

Sources: GB:vault, GB:approvals-security-and-privacy#keep-passwords-and-payment-details-out-of-the-chat.

- **Where.** **Settings → Vault** (a settings pane, desktop and phone), not Connect apps.
- **Items.** **New item** → **Login** (**Website**, **Username or email**, **Password**, **Save login**), **Card**
  (**Scan with camera**, **Upload a photo**, **Save card**), **Contact info** (**Save contact info**), **Import from
  CSV…** (**Choose CSV file**, then an import button with the count). **Hints**: "Use for work purchases". Select an
  item to edit or **Remove**. **Payment accounts** (Link, X Money, Shop Pay: **Connected** / **Connect**) and **Default
  payment method**.
- **Write-only.** "saved passwords stay hidden, and cards show only their last four digits"; "**Replace**, paste the new
  value, and choose **Replace value**".
- **Order of sign-in.** "Vault first, then a connected password manager such as 1Password, then asks you with a Secure
  Form."
- **Secure Form and secret card:** see the cards table in [section 4](#cards-in-the-transcript). A form without the
  save checkbox "saves straight to Vault".
- **Attached card photo.** "Grok Bot offers **Save to Vault**".

## 9. Auto Review: approval cards and Custom Rules

Sources: GB:approvals-security-and-privacy, GB:how-grok-bot-works#4-it-asks-before-it-emails-finance,
GB:settings-and-notifications#auto-review, GB:troubleshooting#an-approval-expired-or-is-blocked.

**The card.** "the proposed operation and its inputs"; answers by kind:

| Card kind                    | Answers                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| Default                      | **Allow once**, **Always allow** (card then shows **Saved to Custom Rules**), **Deny** |
| No rule to offer             | **Allow**, **Deny**                                                                    |
| Terminal command             | **Allow**, **Skip**, **Manage settings**                                               |
| Stopped by an Ask first rule | **Allow**, **Not now**, **Edit rule**                                                  |
| Draft                        | **Send**, **Discard** (header **Needs approval**)                                      |
| Slack thread                 | **Allow once**, **Deny**, **View details**                                             |
| Phone                        | "tap a card to see the full request and all of its buttons"                            |

**Lifetimes.** A card from a chat message "waits for an answer and doesn't expire on a timer"; from background work "it
expires after 30 minutes"; "If you send a new message instead of answering, any open card in that chat closes"; a
closed card "shows **Expired** and says the Bot didn't do the action", and can still offer **Always allow next time**.
Deny: "It won't try that action again or ask you about it until you send another message."

**Where the rules live.** **Settings → General → Bot**: the **Auto-review** switch, and under it **Custom Rules**. Add:
"Under **When Grok Bot wants to:** describe one action in plain words … Under **It should:** choose **Allow
automatically** or **Ask first** … Press **Add Rule**"; edit → **Save Rule** / **Cancel**; phone **Save Rule** /
**Delete Rule**. Limits: 20 of each, 1,000 characters each; "If both kinds of rule match, **Ask first** wins". With Auto
Review off, "your Custom Rules are hidden and not used but kept". Admin locks: "`Required by your admin. You can't turn
this off.`" and "`Required by your admin. You can't edit or delete this rule.`"

**Group chats.** "only the person whose message the Bot is answering can approve; everyone else sees who the card is
waiting on, and group chat cards don't offer **Always allow**"; "Approval requests, secret and login requests, and
email or Slack drafts do not appear in a group".

## 10. Routines and run history

Sources: GB:skills-routines-and-automations, GB:mobile#manage-recurring-work, GB:troubleshooting#a-routine-did-not-run, V1 3:00–3:40.

- **Made in chat.** "Create and change routines by asking the Bot in chat." The chat then shows "Created routine ⓘ
  _name_" (V1).
- **Where they show.** Per Bot, in the details' **Details** tab (desktop) or the profile's **Routines** (phone). There is
  no account-wide routines list in the docs.
- **A routine opened.** **Instruction**, **When to run** ("shows the saved schedule in words", such as "When a Linear
  issue is created"), **Webhook** (**POST to**, **key**, **header**; "Click a field to copy it"), and buttons **Pause** /
  **Resume**, **Test** (→ **Running…**; error **Couldn't start a test run**), **Edit** ("starts a message to the Bot that
  begins “Edit your routine:”"), **Delete routine** (trash, confirms). Right-click: **Pause**/**Resume**, **Test**,
  **Edit**, **Delete**; Team Bot: **Who can use this routine?** → **Only me** / **Everyone with access**.
- **Phone.** **Active**, **Schedule**, **Next run**, **Instruction**, **Run history** (**Running**, **Succeeded**,
  **Failed** with the reason; **No runs yet**); swipe to delete; **Add routine** starts "Set up a routine to"; **Edit
  routine**. "Testing a routine requires the desktop app."
- **Limits and errors.** 50 routines per Bot, 20 run records, ≥ 5 minutes apart, 300 runs an hour per account and 200
  per routine, "`Automation run rate limit exceeded`". "Grok Bot may ask whether to keep routines running after a long
  period away and pause them if there is no response."
- **Time zone.** **Settings → General → Bot → Timezone**, **Auto-detect**; phone **Set Time Zone Automatically**.

## 11. Pages and the Library

Sources: GB:files-and-results#pages, GB:files-and-results#find-a-page-later, GB:mobile#pages-and-the-library.

- **A page** opens from its card: "The page fills the window, and the chat stays open in a smaller panel beside it",
  labeled **Message about** _title_. Rename by clicking the title. "Nothing you do on the page is saved."
- **Share** at the top: **Who can view** → **People you invite** (**Only you** on a personal account; **Viewer**,
  **Remove**), the team, **Anyone with the link**; **Copy link**, **Open in browser**. Refusals: **Public sharing is off
  for Enterprise teams**, **Pages in your personal space can't be team-shared**, **Couldn't update access**, **This page's
  access changed. Make your change again.** Public pages live at `pages.grok.bot`.
- **Library** is per Bot, a tab of the details ("Each Bot also has a **Library**"): "pages, files, and apps the Bot has
  made and the images, videos, and links it sent", newest first under **Today**, **This week**, **Older**, five per group
  with **Show more**; filters **All**, **Pages**, **Media**, **Links**, **Files**, **Apps**, **Pinned**; row **More
  actions** → **Pin** / **Unpin**, **Open**, **Share…**; a mark on shared rows. Phone rows show **Private**, **Team** or
  **Public**; long-press → **Open**, **Share**, **Copy Link**, **Open in Web**; **Try Again** on a load error.
- **Every shared page**: a list on the Cursor dashboard (**Grok Bot Pages**: **Page**, **Visibility**, **Date**, **Copy
  Link**, **Delete**).

## 12. Settings

Sources: GB:settings-and-notifications, GB:mobile#settings, GB:approvals-security-and-privacy, GB:faq.

**Account menu** (the avatar): **Settings** (`Cmd/Ctrl+,`), **Switch account**, **Add account**, **Get Grok Bot for
mobile**, **Weekly usage** at a glance, **New update available** → **Install** → **Restart to update**, **Support** →
**About** (**Copy version info**), **Keyboard shortcuts**, **Send Feedback** (**Include current conversation ID**).

**The Grok Bot settings dialog**: panes **General**, **Computer**, **Vault**, **Usage & Billing**, **Updates**.

| Pane            | Sections and controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| General         | **Account** (sign in/out, **Sign In with Cursor**); **Appearance** (**Follow System** / **Light** / **Dark**, **Accent** = **Bot color** / **Black**, **Language**, **Check Spelling While Typing**); **System** (**Microphone**, **Use hardware acceleration**, **Restart Now**); **Bot** (**Timezone**, **Auto-review** switch, **Custom Rules**); **Import** (**Import Memory to Grok Bot**, **Start Import**, **Add to Memory**); **Security Key** (**Use hardware security keys**); **Team Bots** (**Link** Slack, **Clear connector preferences**) |
| Computer        | **Your computer**: **Execution on this computer** (**Ask every time** / **Always allow** / **Never allow**; **Execution on Local Computer** until listed), **Route traffic through this computer**; **Bot's computer**: **Update Bot's Computer** (text under it says software or computer update), **Reset Bot's Computer**; **Manage devices** (rename, per-device execution, **Remove Computer** while offline)                                                                                                                                       |
| Vault           | See [section 8](#8-vault-and-secure-form)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Usage & Billing | In order: **My plan** (manage, **Billing** → **Manage billing**, **Managed by your organization**, **Cancel trial**); **Usage limits** (weekly use and reset; **Your plan doesn't include Grok Bot usage**); **Grok Bot usage** chart **By Bot** / **By source**; **Additional usage** (**Credits**, **Buy credits**, **Auto top-up**, **Monthly additional usage limit**, or **On-demand monthly limit**); **Resets** (**Usage reset** rows, **Use reset** → **Confirm**, **Refer a friend to get a free reset**)                                       |
| Updates         | **Grok Bot Updates**, **Check for Updates**, **Restart to Update**, **Automatic Updates**                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Recover** has no pane of its own: "You can also get **Recover** from the reconnect screen when the app offers it", with
the confirmation **Recover Grok Bot's Computer**, progress **Continue in Background**, retries **Retry Recovery** /
**Retry Reset**, and **Keep waiting** on a slow update (GB:computer-and-apps#update-recover-or-reset-the-computer).
Errors: "**An agent couldn't pause in time, so the computer was not updated**"; Update "says they aren't ready" when
files are not backed up.

**Phone settings** group: **Bot** (Auto Review, **Custom Rules**, time zone, **Manage your devices**, **Bot Computer**
with **Reset Computer** and disk space), **Notifications** (all Bots), **Language** (**System**), **Haptics**, **Usage**
(**Usage limit resets**, **Usage Limit Reset**), **Send Feedback** (**Include Bot ID**), **Switch Account**, **Delete
Account**.

## 13. Notifications and attention

Sources: GB:settings-and-notifications#control-notifications, GB:mobile#sign-in-and-set-up, GB:initiative.

- Per Bot: "Turn on **Notifications** for a Bot to get a system or mobile notification when that Bot finishes or is
  waiting for you." Phone: a switch in the profile, "Get notified when this Bot finishes or is waiting for you".
  Desktop: "ask the Bot to turn its notifications on or off" (no switch). Groups have no per-Bot switch.
- Desktop vs phone routing: while the desktop is in use, "notifications from Bots you own go to the desktop instead of
  your phone"; "When a Bot needs your input, your phone is notified about 3 minutes later unless you open that Bot, turn
  off its **Notifications**, or hide it".
- The sidebar and dock badge show unread activity; "Opening a conversation marks its current activity as read."
- Proactive check-ins come only from the primary Bot ("marked with a star in the sidebar"); "Notifications control
  alerts, not the check-ins themselves."

## 14. Group chats

Sources: GB:chat-and-collaboration#start-a-group-chat, V1 8:20–8:40, GB:mobile.

- Made from **+** → **Create group chat** (desktop "To:" field with two to six Bots) or **New Group Chat** (phone). "Open
  the group, then edit its generated name if needed." The generated title in V1 is the members' names.
- Messages: "Write normally", `@` a Bot, **Reply** on a Bot's message, `@everyone`. Each Bot answers under its own name
  and picture (V1 8:20). Bots' private messages "show up in the Bots' own chats, not in the group".
- No voice chat, no per-Bot notifications switch, no approval cards, secrets, logins or drafts in a group; group chat
  cards don't offer **Always allow**.

## 15. Search and the command palette

Sources: GB:chat-and-collaboration#find-prior-work, GB:mobile#search-and-review-prior-work.

`Cmd/Ctrl+K` opens one palette that switches Bots and groups, finds messages, files, links and routines, opens settings
and common actions (**New group chat**, **Browse Team Bots**), and jumps to the matching place. **Searched recent
messages** → **Search older**. `Cmd/Ctrl+Shift+F` searches Bots; `Cmd/Ctrl+F` finds in this chat. Phone results are
grouped **Messages**, **Bots**, **Group Chats**, **Files**, **Routines**, **All**.

## 16. Troubleshooting and reconnecting states

Source: GB:troubleshooting unless noted. "Start with the least destructive step."

| State                       | Exact words                                                                                                                                                                                   | What the app offers                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Device offline              | **You're offline** / **Grok Bot refreshes on its own when you're back online**; chat shows **Showing saved messages**                                                                         | nothing to press                                                                                                                         |
| Computer reconnecting       | **Reconnecting**, **Couldn't Reach Grok Bot's Computer**                                                                                                                                      | **Retry**; later **Recover computer**; **Continue in Background**                                                                        |
| Computer blocked by network | the computer's card says **Unreachable** while chat works                                                                                                                                     | —                                                                                                                                        |
| First setup / update        | **Setting up your Grok Bot…**, **Updating Grok Bot's Computer**, **Starting your computer…** (phone), **Update still running**, **Taking longer than usual**                                  | **Keep waiting**; **Recover computer** if stuck                                                                                          |
| Model failure               | **Bot failed to respond**, **Model provider is overloaded**                                                                                                                                   | resend                                                                                                                                   |
| Usage exhausted             | usage banner above the composer                                                                                                                                                               | **Use Reset**, **Invite a Friend**, **Review Usage**                                                                                     |
| App too old                 | **Update required**                                                                                                                                                                           | **Update**, **Restart to update**, **Try again**, **Download the latest version**, **Copy command** (Linux), **Update Grok Bot** (phone) |
| App sign-in                 | stuck sign-in loop                                                                                                                                                                            | **Sign in** again; **Sign In with Cursor** from Settings                                                                                 |
| App connection              | **Needs auth**, **Disconnected**, **Disabled by team admin**, **Reconnect**                                                                                                                   | **Authenticate** / **Authorize**, **Reconnect**, **Remove**                                                                              |
| Missing Bots                | —                                                                                                                                                                                             | "open **Hidden Bots** on desktop or **Show Hidden Bots** on the phone"; "Don't use **Recover** or **Reset** to look for them"            |
| Team Bot                    | **Bot Not Found**, **No Access to This Bot**, **Only team admins can share Bots**, **This Bot's owner has reached their usage limit**, **Your admin has turned off sharing logins with Bots** | —                                                                                                                                        |
| Local tools                 | "Local tools are turned off. The user has set local tool access to Never."                                                                                                                    | known issue                                                                                                                              |
| Voice chat                  | **Voice chat failed**, **Connection lost**, **No connection**, **The call ended unexpectedly**                                                                                                | **Dismiss** (GB:chat-and-collaboration)                                                                                                  |
| Policy block                | **Blocked by your organization's policy**                                                                                                                                                     | **Edit**, **Reset** (GB:inference-hooks)                                                                                                 |

"The app doesn't show service status"; status is at `status.cursor.com`.

## 17. Mobile differences

Source: GB:mobile unless noted.

- Home is the roster with the account avatar (top left), search and **+** (top right) (GP 5); a chat is pushed; the
  profile replaces the right-hand panel.
- Only on the phone: **Duplicate** (iPhone), Siri and Shortcuts (**List Bots**, **Send Message**, **Start Dictation**,
  **Start Voice Chat**), Live Activities, the Action Button, the share sheet, device apps (Calendar, Contacts, Location,
  Alarms; iPhone also Reminders, Home), **Haptics**, the per-Bot **Notifications** switch.
- Not on the phone: **Update** and **Recover** of the computer ("Use desktop Grok Bot to update or recover it"), **Test**
  on a routine, **Teach a task**, renaming a page, custom connectors, some sign-ins (**Connect on your computer**).
- Different words: **Title** for the label; **Unhide** for **Show in sidebar**; **Authorize** for **Authenticate**;
  **Replace Primary Bot…**; **Share as Template**; **Start dictation** for **Start voice input**; **Calling…** for
  **Connecting…**; **Usage** for **Usage & Billing**; **System** for **Follow System**.

## 18. Other surfaces

- **Slack and Microsoft Teams**: a Team Bot's own app; mention it in a channel or thread or DM it
  (GB:create-a-team-bot#add-it-to-slack, GB:microsoft-teams). A personal Bot in a Slack DM replies in the app chat, not
  Slack (GB:chat-and-collaboration#let-bots-hand-work-off).
- **X Chat** and **@bot on X**: the same Bots in X's chat; tagging @bot hands a post to the main Bot, and @bot replies
  only with a confirmation (GB:tag-on-x).
- **Meetings**: the Bot joins as "**Bot name (your first name's Bot) - transcribing**", answers in the meeting chat, and
  sends a summary and action items after (GB:meetings).
- **Deep links**: `grokbot://app/v1/prompt?id=&text=` fills the composer; `https://x.ai/bot/plugin/<id>` opens an app
  with **Add** ready (GB:deep-links).

## 19. Prebuilt Bots: the marketplace

Sources: MKT, the bot pages listed above, GB:overview#prebuilt-bots-to-get-started, GB:bots#add-a-bot-from-a-template.

- **The gallery** is a web page on x.ai, not a screen in the app: "To browse Bot templates, open **Connect apps** in
  the sidebar and choose **Bot templates**. The gallery opens on x.ai in your browser."
- **Structure.** Title **Marketplace**; category tabs **All**, **From Grok Bot Team**, **Engineering**, **Sales**,
  **Marketing**, **Design**, **Personal**, **Recruiting & People**, **Product**, **Operations**; a **Featured** row
  (picture, name, "by" creator); per category four cards (name, "by" creator, one-paragraph job) with **Add** and **View
  all**.
- **A bot page.** **Back to Bot Marketplace**, picture, name, "By" creator, the job in one paragraph, **Import Bot**, and
  the template's standing instructions as bullets (Overheard: "One job: … Quiet on dead days. Never invent hits.",
  "Draft-only: deliver digests in this chat by default", "Create Daily mention monitor only after the watch-list
  interview, … enabled=false, then ask once to Enable").
- **The voice of every listing:** one job, what it works from, and what it never does without you ("Never spends,
  signs, or sends without you", "never sends without you", "Engineering doesn't start until you approve it").
- **Adding one.** "Open a template link and choose **Import Bot** to add your own copy of that Bot"; the preview on x.ai
  has **Add to Grok Bot**; "They need the Grok Bot app to finish adding it"; adding "accepts the third-party bot terms".
  A template carries "its identity, description, skills, and routines", never "your computer, logins, or conversation
  history".
- **Meta-bots.** **dr eggbot** "Asks you a few questions, then sets up the Bots for you, one job each"; **tinkabot**
  "Wraps an API in a plugin made of an MCP server and skills, tests it, and publishes it only when you say so"; **Alfred**
  "Designs, audits, and governs your Grok Bot organization".

## 20. Use-case templates

Source: GB:use-cases, GB:get-started#4-hand-it-a-first-task, XB ("Give each Bot a job").

The docs teach by starter prompts in three tiers, each a title, a one-line outcome, and a **Starter prompt** that ends
with its boundary ("don't send it", "don't book anything"):

1. **Connect your apps and get help with your work**: Morning briefing, Inbox manager, Competitive intelligence, Travel
   coordinator, Meeting prep.
2. **Turn tasks you repeat into a Bot**: Sales development, Invoice coordinator, Content marketer, Talent scout, Paid
   media, Expense manager, Product performance, Bug reproduction, Account health.
3. **Build a team of Bots for a bigger goal**: Campaign team, Month-end close, Support queue (three Bots each, a
   schedule, "Ask your primary Bot to set up this team").

XB shows the same as tabs: **Sales Outbound**, **Talent Scout**, **Paid Media**, **Expense Manager**, **Product
Performance**, **Bug Reproduction**, **Account Health**, **Chief of Staff**, each with one paragraph and **Explore more
bots**.

## Terminology

Our terms are from `app/app.contract` (`C:<line>`), `app/app.ts` (`T:<line>`) and the Worker pages they open, at
`origin/main` `1beb111`. "Proposed" is the word the app would show; a blank means keep ours.

| Grok term                                                                                                             | Meaning                                                             | Ours now                                                                                                                                                                                                   | Proposed                                                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Bot**                                                                                                               | A durable teammate: name, picture, label, job, conversation, memory | "bot" lowercase; an unnamed one reads "New bot" (T:1819, T:1865); compose button aria "New bot" (C:2038)                                                                                                   | **Bot** in UI strings                                                                                  |
| **primary Bot** (first one named **Grok Bot**, star badge)                                                            | The main point of contact that checks in and coordinates            | Named "Main" (`src/protocol.ts:44`); labelled "Chat" in a workspace (T:1816); "Main chat" on the take-over page's screen picker (`src/browser.ts`)                                                         | Name the Bot at onboarding (default the product's name); a star badge marks it; "primary Bot" in menus |
| **New Bot** / **Create New Bot** / **Create**                                                                         | Make a Bot (`Cmd/Ctrl+N`)                                           | Header compose button, dialog "New bot" with "Create" (C:3067–3071)                                                                                                                                        | **+** → **Create new Bot**; dialog **Create New Bot** with shape and color                             |
| **Create group chat** / **New group chat**                                                                            | 2–6 Bots in one chat                                                | Menu "New group chat" (C:2066), dialog (C:3077)                                                                                                                                                            | **Create group chat** in the **+** picker                                                              |
| **label** (phone: **Title**), **Add a label**                                                                         | A role line under the name and a chip in the roster                 | —                                                                                                                                                                                                          | Add                                                                                                    |
| **picture** / **avatar** (**Bot**, **Generate**, **Upload**, **Set avatar**)                                          | The Bot's face                                                      | "Picture" submenu of emoji (C:3318, C:473)                                                                                                                                                                 | **Change picture**, shape and color first                                                              |
| **Rename Bot**                                                                                                        |                                                                     | "Rename" (C:3314), dialog "Name this chat" (C:3102)                                                                                                                                                        | **Rename Bot**                                                                                         |
| **Pin** / **Unpin**                                                                                                   |                                                                     | Same (C:3330–3333)                                                                                                                                                                                         |                                                                                                        |
| **Move to new section** / **Move to**                                                                                 | Roster sections                                                     | —                                                                                                                                                                                                          | Add                                                                                                    |
| **Hide from sidebar** / **Show in sidebar** / **Hidden Bots**                                                         |                                                                     | Same verbs (C:3336–3339); fold "Hidden bots (N)" (C:2213)                                                                                                                                                  | **Hidden Bots** with the count at the right                                                            |
| **Delete**                                                                                                            | Erase a Bot                                                         | Same (C:3342, C:3111)                                                                                                                                                                                      |                                                                                                        |
| **Share** → **Create a copy** → **Publish** → **Copy link**; **template**                                             | Share a Bot as a template                                           | "Share as template" in the row menu (C:3327)                                                                                                                                                               | **Share** in the details panel                                                                         |
| **Import Bot** / **Add to Grok Bot** / **Bot templates**                                                              | Add a template                                                      | "Import a bot" (C:2068, C:3093), field "t_… or a link" (C:3094)                                                                                                                                            | **Import Bot**; **Bot templates** in Connect apps                                                      |
| **View conversation details**; **Details** / **Library** / **Computer**                                               | The right-hand panel                                                | ⓘ popover "Runtime details" with Model, Thinking, Usage (C:2243–2258)                                                                                                                                      | The details panel; drop **Model** (Grok shows no model)                                                |
| **Messaged** / **Message from**                                                                                       | A handoff between Bots                                              | "Messaged" only (C:2424)                                                                                                                                                                                   | Add **Message from**                                                                                   |
| **Making progress**                                                                                                   | The working line                                                    | Work capsule, "Working on it · Ns" (C:776)                                                                                                                                                                 | **UNVERIFIED** whether to rename; see screen map                                                       |
| **Reply**, reactions                                                                                                  | Answer one message                                                  | "Quote reply" (C:2336)                                                                                                                                                                                     | **Reply**                                                                                              |
| **More message actions**                                                                                              | A message's `⋯`                                                     | "Message actions" (C:2338) with time and "Fork from here" (C:2438)                                                                                                                                         | **More message actions**                                                                               |
| **Start voice input** (dictation)                                                                                     | Speech into the composer, editable                                  | "Record a voice note" (C:2654), sent as "Voice note · …" (C:2321)                                                                                                                                          | **Start voice input**, text lands in the field                                                         |
| **Connect apps**                                                                                                      | The app catalog                                                     | Sheet "Connected apps & vault" (C:2088, C:2967)                                                                                                                                                            | **Connect apps** in the sidebar foot                                                                   |
| **Added**, **Needs auth**, **Disconnected**, **Connected**, **Reconnect**, **Authenticate**                           | App states                                                          | —                                                                                                                                                                                                          | Add                                                                                                    |
| **Add a custom connector** (**Remote HTTPS**, **Command**)                                                            | MCP by URL or command                                               | "Add" form with "MCP server" (C:3053), list "MCP servers" (C:3020)                                                                                                                                         | **Add a custom connector**                                                                             |
| **Vault** (**New item**: **Login**, **Card**, **Contact info**)                                                       | Saved logins and payment                                            | "Vault logins" inside the apps sheet (C:3033)                                                                                                                                                              | **Settings → Vault**                                                                                   |
| **Secure Form**, **Securely save to Bot's vault**                                                                     | Fill a page without the Bot seeing it                               | "Secure form" (C:2524), "Save securely" / "Decline" (C:2538–2540), "Never shown to your bot. Kept for … in this workspace." (C:2533)                                                                       | **Secure Form**; "Never shown to your Bot. Filled directly to _site_."                                 |
| **Auto Review**, **Custom Rules**, **Ask first**, **Allow automatically**, **Add Rule**                               | Approval policy                                                     | Sheet "Approval rules" (C:2090, C:2869) with "Auto Review", "Ask first (N of 20)", "Allow automatically (N of 20)", "Add rule" (C:2878–2907)                                                               | **Custom Rules** under **Settings → General → Bot**                                                    |
| **Needs approval**, **Allow once**, **Always allow**, **Deny**, **Expired**, **Edit rule**, **Saved to Custom Rules** | The approval card                                                   | "Needs approval", "Needs approval · Draft" (T:1933–1936); "Allow once"/"Allow", "Deny", "Send"/"Discard" (T:1964–1965); "Always allow" (C:2583); "Background work. Not done unless answered by …" (C:2570) | Add **Expired**, **Edit rule**, **Saved to Custom Rules**                                              |
| **Disable drafts for Bot**                                                                                            | Send without drafts                                                 | —                                                                                                                                                                                                          | Add (per Bot)                                                                                          |
| **Open computer**, **Take control**, **Take over**, **I'm done**                                                      | Hand the screen to the person                                       | "Take over" (C:2419); menu "Open the computer's screen" (C:2076) opens "Workspace browser" (`src/browser.ts:363`)                                                                                          | **Open computer**, **Take control**, **I'm done**                                                      |
| **Teach a task**; "_Bot_ is watching and learning"; **Learn from demonstration**                                      | Record a demonstration                                              | "Teach a task" / "Stop and teach" on the take-over page (`src/browser.ts:385`)                                                                                                                             | Banner "_Bot_ is watching and learning"                                                                |
| **Bot's computer**: **Update Bot's Computer**, **Recover computer**, **Reset Bot's Computer**                         | The shared cloud computer                                           | Sheet "Computer" from "Computer settings" (C:2092, C:2917), "Recover" / "Reset" (C:2949–2958), "Disk" (C:2936)                                                                                             | **Settings → Computer → Bot's computer**                                                               |
| **Routine**, **When to run**, **Instruction**, **Run history**, **Paused**, **Active**, **Test**, **Delete routine**  | A scheduled or triggered job of one Bot                             | "Activity & schedules" (C:2070), section "Scheduled" (C:2695), "Pause instruction" / "Resume instruction" / "Cancel instruction" (C:2728–2730), "Recent runs (N)" (C:2717), "Paused" (C:2707)              | **Routines** in the Bot's details; **Pause**, **Resume**, **Delete routine**, **Run history**          |
| **Webhook**: **POST to**, **key**, **header**                                                                         | A routine's trigger                                                 | Card "Event trigger" with "URL", "Key", "Email" (C:2398–2407)                                                                                                                                              | **Webhook** with **POST to**, **key**, **header**                                                      |
| **skill**, **Private skills**                                                                                         | Saved instructions                                                  | `save_skill` (`src/skills.ts:29`), no list in the app                                                                                                                                                      | **Private skills** under Connect apps                                                                  |
| **Library** (per Bot), **Today** / **This week** / **Older**                                                          | What a Bot made                                                     | Workspace-wide sheet "Library" (C:2072, C:2735)                                                                                                                                                            | A **Library** tab per Bot                                                                              |
| **Share…**, **Who can view**, **Anyone with the link**, **Copy link**                                                 | Page sharing                                                        | "Share by link", "Stop sharing", "Remove" (C:2762–2767)                                                                                                                                                    | **Share…** with **Who can view**                                                                       |
| **Needs attention**, **Unread activity**                                                                              | A row's attention state                                             | Sidebar section "Needs you" (C:2154), "Stuck" (C:2146)                                                                                                                                                     | Mark the row too; see open question below the screen map                                               |
| **Notifications** (per Bot)                                                                                           | Push when a Bot finishes or waits                                   | —                                                                                                                                                                                                          | Add                                                                                                    |
| **Settings** (General, Computer, Vault, Usage & Billing, Updates)                                                     | One dialog                                                          | Separate sheets from `⋯`: "Workspace settings" (C:2086), "Approval rules", "Computer settings", "Connected apps & vault"                                                                                   | One **Settings** sheet with panes                                                                      |
| **Weekly usage limit**, **Usage & Billing**, **By Bot**                                                               | Spend                                                               | "Weekly spend pool" in Workspace settings (C:2815); per-chat "Usage" in the ⓘ popover (C:2258)                                                                                                             | **Usage** pane with **Weekly usage limit** and a by-Bot breakdown                                      |
| **Timezone**                                                                                                          | Routines' zone                                                      | Per routine IANA zone (C:290)                                                                                                                                                                              | **Timezone** in Settings → Bot                                                                         |
| **Reconnecting**, **Couldn't Reach Grok Bot's Computer**, **You're offline**, **Showing saved messages**              | Connection states                                                   | "Reconnecting…", "Connection failed" (C:779); "Connection unavailable" / "Could not load sessions." (C:1996–1997)                                                                                          | Add the computer's own states                                                                          |
| **Search** palette (`Cmd/Ctrl+K`), **Search older**                                                                   | One palette                                                         | Sidebar field "Search chats & messages" (C:2050)                                                                                                                                                           | Keep the field, add Bots, files and routines                                                           |
| _(account)_                                                                                                           | Grok has one account, one computer                                  | "Workspace" section (C:2181), "Your workspaces" (C:2005), "New workspace" (C:2012)                                                                                                                         | Keep: ours-only                                                                                        |
| _(no Grok term)_                                                                                                      |                                                                     | "Fork from here" (C:2438), "Forks" (C:2198), "Activity & schedules" (C:2070), "Connect another device" (C:2079), "Display name" (C:2084)                                                                   | Keep: ours-only                                                                                        |
| Composer placeholder "Ask _Bot_" / "Message _names_"                                                                  |                                                                     | "Message the agent…" or "Message _title_…" (C:842)                                                                                                                                                         | "Ask _Bot_" in a 1:1 chat, "Message _names_" in a group                                                |
| First message by the Bot, a choice card                                                                               |                                                                     | Empty transcript "Ask for changes, investigate an issue, or review running work." (C:2291); row lines "Ask it anything, or hand it a job" (T:1838), "Give it its job" (T:1869)                             | The Bot greets and asks its first question                                                             |

## Screen map

### Ours → Grok

Our screens are the routes and dialogs of `app/app.contract` (routes C:479–508) and the Worker's own pages.

| Ours                                                                                | Where          | Grok counterpart                                                                                          |
| ----------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------- |
| Sign in: device token (`token-screen`, C:1977)                                      | gate           | Welcome **Sign in** / **Log in** (browser sign-in); ours-only device token                                |
| Connection unavailable / Loading (`list-screen`, C:1995–2002)                       | gate           | **You're offline** / **Showing saved messages**                                                           |
| Your workspaces (`no-repo-screen`, C:2004)                                          | gate           | ours-only (Grok has one account, no workspace list)                                                       |
| Welcome: display name (`name-screen`, C:2016)                                       | gate           | ours-only (Grok uses the account name)                                                                    |
| Sidebar home (`home`, C:2026)                                                       | `/`            | Sidebar (roster)                                                                                          |
| ⋯ workspace menu (C:2064)                                                           | popover        | Account menu                                                                                              |
| Row ⋯ menu (C:3312)                                                                 | popover        | Bot's right-click menu                                                                                    |
| Needs you / Stuck sections (C:2146–2162)                                            | sidebar        | ours-only; Grok marks rows (**Needs attention**)                                                          |
| Forks section (C:2198)                                                              | sidebar        | ours-only                                                                                                 |
| Hidden bots fold (C:2213)                                                           | sidebar        | **Hidden Bots**                                                                                           |
| Background pulse (C:2220)                                                           | sidebar foot   | ours-only (Grok shows working state on the row)                                                           |
| Chat (`chat`, C:2230)                                                               | `/chat/:id`    | A Bot's chat                                                                                              |
| ⓘ Runtime details popover (C:2243)                                                  | popover        | Partly the right-hand details panel; Model and Thinking are ours-only                                     |
| Settings override strip (C:2267)                                                    | chat           | ours-only                                                                                                 |
| Work capsules                                                                       | chat           | Tool activity in the transcript and **Making progress** (expanded form **UNVERIFIED**)                    |
| Take-over call (C:2417)                                                             | chat           | **Computer** card **Action needed** → **Take over**                                                       |
| Event trigger card (C:2398)                                                         | chat           | Routine **Webhook** section                                                                               |
| Secure form (C:2524)                                                                | above composer | **Secure Form** / secure secret card, in the transcript                                                   |
| Approval card (C:2548–2590)                                                         | above composer | Approval card / draft card, in the transcript                                                             |
| Fork field (C:2593)                                                                 | composer       | ours-only                                                                                                 |
| Composer with voice note (C:2626–2661)                                              | chat           | Composer with **Start voice input** and **Start voice chat**                                              |
| Activity & schedules (`activity`, C:2664)                                           | sheet          | Routines in each Bot's details; the rest (Stuck, Working, Waiting) is ours-only                           |
| Library (`library`, C:2733)                                                         | sheet          | Per-Bot **Library** tab                                                                                   |
| Connect another device (`device`, C:2770)                                           | sheet          | ours-only (Grok: **Manage devices** lists devices, sign-in is per device)                                 |
| Display name (`profile`, C:2790)                                                    | sheet          | ours-only                                                                                                 |
| Workspace settings (`config`, C:2804): weekly pool, settings text, Delete workspace | sheet          | **Usage & Billing → Usage limits**; delete is ours-only                                                   |
| Approval rules (`rules`, C:2865)                                                    | sheet          | **Settings → General → Bot → Custom Rules**                                                               |
| Computer (`machine`, C:2913)                                                        | sheet          | **Settings → Computer → Bot's computer**                                                                  |
| Connected apps & vault (`apps`, C:2963)                                             | sheet          | **Connect apps** (catalog) + **Settings → Vault** + **Slack** (Team Bot's **Bring to your team's Slack**) |
| New bot dialog (C:3067)                                                             | dialog         | **Create New Bot**                                                                                        |
| New group chat dialog (C:3075)                                                      | dialog         | **Create group chat** "To:" picker                                                                        |
| Import a bot dialog (C:3093)                                                        | dialog         | x.ai template page **Import Bot** / **Add to Grok Bot**                                                   |
| Rename, Delete chat dialogs (C:3102, C:3110)                                        | dialog         | **Rename Bot** inline edit; **Delete** confirmation                                                       |
| Delete workspace (C:3119)                                                           | dialog         | ours-only                                                                                                 |
| Rules confirm (C:3127), Recover/Reset confirm (C:3134)                              | dialog         | Custom Rules (no confirm documented); **Recover Grok Bot's Computer** confirmation                        |
| Lightbox (C:3147)                                                                   | dialog         | Full-screen image viewer                                                                                  |
| Workspace browser / take-over page (`src/browser.ts`)                               | separate tab   | The computer view inside the app (right-panel preview, then the full window)                              |
| Pages (`src/pages-route.ts`)                                                        | separate tab   | A page opened beside the chat                                                                             |
| Onboarding / instance setup (`src/onboarding-view.ts`)                              | Worker page    | ours-only (GitHub App setup)                                                                              |

### Grok → ours

| Grok screen                                                                                 | Ours                                                                                                                                |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Welcome, access, paywall, tour, computer setup                                              | Part: device-token sign-in and display name; **missing**: tour, setup progress                                                      |
| **Introducing your primary Bot**                                                            | **missing** (Main always exists)                                                                                                    |
| Sidebar with pinned tiles, label chips, unread and working marks, sections, star            | Part: rows with picture and last line, pin, hidden fold; **missing**: labels, unread dot, working mark, sections, star, time column |
| **+** "To: Start a chat with…" picker                                                       | **missing** (compose button opens a name dialog)                                                                                    |
| **Create New Bot** with shape and color                                                     | Part (name only; emoji picture later)                                                                                               |
| Picture editor (**Bot**, **Generate**, **Upload**)                                          | Part (emoji list)                                                                                                                   |
| A Bot's chat: bubbles in Bot color, choice cards, connect cards, draft cards, handoff lines | Part: editorial transcript, approval card, "Messaged"; **missing**: choice card, connect card, **Message from**, Bot color          |
| Right-hand details panel (**Details**, **Library**, **Computer**)                           | **missing**                                                                                                                         |
| Computer preview and in-app computer view, **Take control**, **I'm done**                   | Part: the take-over page in its own tab; **missing**: preview, in-app view, I'm done                                                |
| **Teach a task** banner                                                                     | Part (on the take-over page)                                                                                                        |
| **Connect apps** catalog with **Installed**, **Needs auth**, **Reconnect**, **Accounts**    | Part (a form to add a connector; no catalog, no states)                                                                             |
| **Add a custom connector**                                                                  | Has (MCP server by URL; by command through chat)                                                                                    |
| **Settings → Vault**                                                                        | Part (vault logins in the apps sheet; no cards, contact info, CSV import)                                                           |
| Secure Form, secure secret card                                                             | Has                                                                                                                                 |
| Approval card variants, **Expired**                                                         | Part                                                                                                                                |
| **Custom Rules**                                                                            | Has (as its own sheet)                                                                                                              |
| A routine opened (**Instruction**, **When to run**, **Webhook**, **Test**, **Edit**)        | Part (scheduled rows with menu and Recent runs; no detail, no Test)                                                                 |
| Page beside chat, page **Share** with **Who can view**                                      | Part (page in its own tab; share by link)                                                                                           |
| Per-Bot **Library**                                                                         | Part (workspace-wide)                                                                                                               |
| Settings dialog (General, Computer, Vault, Usage & Billing, Updates)                        | Part (separate sheets)                                                                                                              |
| **Usage & Billing**                                                                         | Part (weekly pool)                                                                                                                  |
| **Manage devices**                                                                          | **missing** (Connect another device is the inverse)                                                                                 |
| Notifications per Bot                                                                       | **missing**                                                                                                                         |
| Search palette across Bots, files, routines                                                 | Part (messages and rows)                                                                                                            |
| Group chat                                                                                  | Has                                                                                                                                 |
| Voice chat, phone calls, meetings, X                                                        | **missing** (out of scope in the parity research)                                                                                   |
| Reconnecting / unreachable computer states                                                  | **missing** for the computer; Has for the session socket                                                                            |
| Marketplace (web)                                                                           | **missing**                                                                                                                         |
| Use-case starter prompts                                                                    | **missing**                                                                                                                         |

### Top gaps, ranked

1. **The right-hand details panel** (Details with routines, Library, Computer preview): it is Grok's second pane and
   carries routines, the Library and the computer; ours spreads them over three sheets and a separate tab.
2. **The in-app computer view and Take control / I'm done**: ours opens a separate "Workspace browser" tab with no
   preview and no hand-back.
3. **Connect apps as a catalog with states** (Added, Needs auth, Reconnect, accounts) and in-chat connect cards; ours is
   a credentials form.
4. **Roster marks**: label chip, unread dot, working mark, time column, primary star, sections.
5. **The + picker and Create New Bot with shape and color**, and the Bot greeting first with a choice card.
6. **Routines per Bot, opened as a detail** (Instruction, When to run, Webhook, Test, Edit in chat).
7. **One Settings sheet with panes** (General with Bot, Computer, Vault, Usage), Vault moved out of the apps sheet.
8. **Per-Bot notifications and unread state.**
9. **Computer reconnect and setup states** with the least-destructive order.
10. **Prebuilt Bots and starter prompts** (marketplace, use cases).

## Reference stills

Small crops captured for internal comparison on 2026-11-21, not product assets. Frames from videos were taken in a
private browser at the position given; store crops are from the listings' own screenshots.

| File                                                                              | Shows                                                                                   | Source          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------- |
| [desktop-three-pane.jpg](grok-bot-reference/desktop-three-pane.jpg)               | Sidebar, chat with a choice card, details panel on **Computer**                         | V1, about 4:40  |
| [sidebar-roster.jpg](grok-bot-reference/sidebar-roster.jpg)                       | Rows with label chips, primary star, unread dot, group row                              | V1, about 2:20  |
| [new-bot-menu.jpg](grok-bot-reference/new-bot-menu.jpg)                           | **+** picker: "To: Start a chat with…", **Create new Bot**, **Create group chat**       | V1, about 1:20  |
| [bot-details-panel.jpg](grok-bot-reference/bot-details-panel.jpg)                 | Details panel: share, close, picture, **Add a label**, **Details / Library / Computer** | V1, about 2:20  |
| [question-and-connect-card.jpg](grok-bot-reference/question-and-connect-card.jpg) | Answered choice card, Gmail connect card **Added**, **Making progress**                 | V1, about 2:20  |
| [draft-card.jpg](grok-bot-reference/draft-card.jpg)                               | Email draft card fields                                                                 | V1, about 3:20  |
| [teach-banner.jpg](grok-bot-reference/teach-banner.jpg)                           | "Dough is watching and learning" with stop and timer                                    | V1, about 5:20  |
| [handoff-lines.jpg](grok-bot-reference/handoff-lines.jpg)                         | **Messaged** / **Message from** lines, **Hidden Bots 13**                               | V2, about 0:15  |
| [mobile-home.jpg](grok-bot-reference/mobile-home.jpg)                             | Phone home: pinned row with star, list with times                                       | GP screenshot 5 |
| [mobile-create-bot.jpg](grok-bot-reference/mobile-create-bot.jpg)                 | Phone **Create New Bot**                                                                | GP screenshot 2 |
| [mobile-plugins.jpg](grok-bot-reference/mobile-plugins.jpg)                       | Phone **Plugins** catalog                                                               | GP screenshot 4 |
| [mobile-draft-card.jpg](grok-bot-reference/mobile-draft-card.jpg)                 | Phone draft card with **Manage Rules**, **Save Draft**, **Send**                        | AS screenshot 5 |
