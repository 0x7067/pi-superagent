# The main conversation, the chats a person starts, and the chats an older version made

The session holds the main conversation (id 1), the chats a person starts of their own (`conversation.create`, marked
by the `app.person-chat` document of their conversation) and the conversations a task owns: a work item's worker, a
subagent, triage, a history search. Chats an older version started or forked before #64 carry no such document: they
are deleted when the session starts (the Worker logs `Removed conversations the session does not hold` with their
ids), and nothing lists, opens, prompts or searches them. `scripts/conversations-check.mjs` drives the socket checks;
it reads `AGENT_URL` and `ADMIN_TOKEN` as `live-chat.mjs` does.

A chat a person starts is a conversation of the session that no task and no work item owns: the snapshot lists it (with
its title once the agent has named it from its first message), it opens and takes prompts like the main conversation,
and the app shows a `New chat` control in the sidebar header that sends `conversation.create`.

## Make the old chats

Only a version before #64 makes them. Run 434fa7e, the last one, in a worktree of its own and write in it:

```sh
git worktree add --detach ../old 434fa7e && cp -a .dev.vars ../old/ && (cd ../old && pnpm install)
(cd ../old && PORTLESS=0 DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock pnpm dev --port 5190 --strictPort)
AGENT_URL=http://localhost:5190 node scripts/conversations-check.mjs seed quokkaplum walrusfig   # another terminal
```

It prints `main entry <e> holds walrusfig`, `created <A> holds quokkaplum` and `forked <F> from entry <e>`. Stop that
Worker (two cannot run at once: both take the inspector port 9229), start this checkout on a copy of its state (it
replaces the checkout's own local session), and run the doctor:

```sh
rm -rf .wrangler/state && mkdir -p .wrangler && cp -a ../old/.wrangler/state .wrangler/state
PORTLESS=0 DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock pnpm dev --port 5191 --strictPort   # AGENT_URL=http://localhost:5191
```

## Listed, opened, prompted, made

```sh
node scripts/conversations-check.mjs check <A> quokkaplum walrusfig
node scripts/conversations-check.mjs check <F> quokkaplum walrusfig
```

Pass, for each id:

1. `snapshot conversations: 1`, and any other id in it carries `(owner <n>)`; `snapshot lists <id>: no`.
2. `conversation.entries`, `conversation.open` and `prompt.submit` each answer `refused: Conversation <id> does not
   exist`.
3. `session.search quokkaplum: 0 matches` and `session.search walrusfig: 1 matches in conversation 1`.
4. `conversation.fork` gets `error invalid_command "Unknown command type: …", closed 1002`, and
   `conversation.create` answers `ok, conversationId <n>` with a chat the snapshot then lists.

A version before #64 lists both chats, answers `ok` to all three (`quokkaplum returned` for `<A>`), and finds
quokkaplum in conversation `<A>`. The old chats stay unlisted however many chats a person starts now: theirs carry
the `app.person-chat` document and the old ones do not.

## The agent's search

```sh
node scripts/live-chat.mjs "Call search_history once, with this question: which conversations contain the word quokkaplum, and which contain the word walrusfig? Ask it to search for exactly those two words. Then tell me its answer."
```

Pass: under `--- subagent conversation <n>`, `search_conversations` for `quokkaplum` answers
`{"matches":[],"truncated":false}` and for `walrusfig` lists `"conversationId":1,"entryId":<e>`; no match names `<A>` or
`<F>`. The search skips the turn that asks, so the prompt's own words never match. Before #64 quokkaplum is found in
conversation `<A>`.

## The app

Build the app for the Worker and mint a device token `$T` ([ui.md](ui.md), [device-tokens.md](device-tokens.md)). Each
drive signs in first, and `grep -vF "$T"` keeps the token out of the output:

```sh
AGENT_URL=$AGENT_URL pnpm app:build
drive() { AGENT_URL=$AGENT_URL pnpm app:agent --seed "$(date +%s)" "clock +2000 real" "type token-input $T" \
  "tap token-save" "clock +3000 real" "$@" 2>&1 | grep -vF "$T"; }
drive tree | grep -E '\[row-title-'
drive "type root /chat/<A>" "clock +3000 real" state tree | grep -oE '"routed":"[0-9]+"|\[conversation-heading\] "[^"]*"|\[(live-error|failure)\].*'
drive "tap conversation-1" "clock +3000 real" "tap bubble-<e>" "clock +1000 real" tree | grep -E '\[(time|fork)-<e>\]'
drive "tap tab-search" "clock +1000 real" "type search-input quokkaplum" "clock +3000 real" tree \
  "type search-input walrusfig" "clock +3000 real" tree | grep -E '\[search-input\]|\[hit-title|\[search-empty\]'
```

Pass:

1. The list shows `[row-title-1] "Main chat"`, the chats a person started, and work items' rows; neither `<A>`
   nor `<F>` has one.
2. The link to `<A>` lands on `"routed":"1"` and `[conversation-heading] "Main chat"`, with no `live-error` or
   `failure`: an old bookmark opens the main chat.
3. The tapped message shows `[time-<e>]` and no `[fork-<e>]` ("Branch from here").
4. The search field reads `label="Search the main chat"`; quokkaplum shows `[search-empty]` and walrusfig
   `[hit-title-1-<e>] "Main chat"`.

Before #64: rows `Conversation <A>` and `Fork of conversation 1`; the link opens `Conversation <A>`; the tapped message
offers `[fork-<e>] label="Branch from this entry"`; the field reads `Search the conversations` and quokkaplum finds
`[hit-title-<A>-…]`.

## A tab left on an old chat across a deploy

When the Durable Object starts on new code with a hibernated socket still watching `<A>`, that socket alone is closed
with 1012 and the session starts for everyone else. A local Worker drops every socket when it stops (`watch` prints
`closed 1006`), so locally the workerd test proves it:

```sh
pnpm exec vitest run test/chat.test.ts -t "starts with a socket left on a chat the session no longer holds"
```

Pass: `1 passed`. Put on a version before #64, the same test times out: the socket keeps watching the old chat.

Cloudflare keeps a hibernated socket connected while its object adopts new code (deferred code updates, changelog
2026-10-30), so a separate Worker in single-repository mode can demonstrate it too. Start it at 434fa7e and
seed it, run `TIMEOUT_MS=900000 node scripts/conversations-check.mjs watch <A>` in a second terminal and wait a minute
for the object to hibernate, deploy this checkout to the copy, then run `node scripts/conversations-check.mjs snapshot`.
Pass: `snapshot` prints the session's conversations without `<A>`, and `watch` prints `closed 1012 The conversation is
no longer part of this session`. This step has not been driven on a copy yet; the workerd test is the proof until
it is. Keep permanent Ravn staging in shared mode for this legacy scenario.

## Activity opens a task's conversation

A subagent that sleeps keeps its tasks under Running long enough to drive the app:

```sh
node scripts/live-chat.mjs "Spawn one background subagent labelled waiter to do this: run the command sleep 150 in the sandbox, then report done. Then tell me you spawned it." &
drive "tap tab-activity" "clock +2000 real" tree | grep -E '\[(working-heading|work-[0-9]+|work-title-|work-doing-)'
drive "tap tab-activity" "clock +2000 real" "tap work-<the waiter's conversation>" "clock +3000 real" tree \
  | grep -E 'conversation-heading|\[text-[0-9]+-0\]'
```

Pass: `[working-heading] "Working"` lists a `work-<n>` row whose `work-title-<n>` is `Subagent: waiter` and whose
`work-doing-<n>` says what it does now (`Running a tool` while the sleep runs); that row opens
`[conversation-heading] "Subagent (id: <n>, owner: 1)"`, whose first message is the subagent's task. Before #64 the
subagent's conversation opens the same way; its owner is the conversation `live-chat.mjs` created.
