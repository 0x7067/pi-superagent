# The web app (Exact)

The interface is the Exact app in `app/`, built for one backend address and served by the Worker as static assets.
Locally, build it for the address `pnpm dev` printed, `AGENT_URL=$AGENT_URL pnpm app:build` (the running Worker serves
the new build without a restart); `pnpm run deploy:verify` builds it for the copy's address.

## Drive it

`$BASE` is the Worker's address (`$AGENT_URL`) and `$TOKEN` a device token (see `device-tokens.md`); neither the local
Worker nor the copy has Cloudflare Access in front, so the app asks for the token on first load.

```sh
curl -s -o /dev/null -w '%{http_code}\n' $BASE/                 # 200, the app's page
curl -s -o /dev/null -w '%{http_code}\n' $BASE/chat/1           # 200, the same page (deep link)
curl -s $BASE/app.js | grep -o "$(git rev-parse --short HEAD)"  # the commit the live build was made from
```

In a browser at `$BASE`:

1. The sign-in screen shows `Or use a device token`. Paste `$TOKEN` and press Save; the repository's session opens (the
   only session there is), no name prompt shows and the header names the repository.
2. The address is `/chat/1` (a window under 900 pixels wide stays on the list at `/`; open Main chat there) and no
   connection line shows. There is no way to create another session.
3. Send `Reply with the single word: ok`; the message appears at once, then the answer streams in.
4. Reload; the same session and transcript return with no token prompt.
5. Open the Activity tab; it lists what runs, waits and is scheduled (`No active tasks` when nothing does), and
   choosing a task opens its conversation in the Chats tab.

Pass: every step shows what it says, and the browser console holds no error.

`pnpm app:agent` drives the same steps in headless Chromium against the running Worker, at 420 pixels wide. Each drive
starts with empty browser storage, so it signs in first; give the clock a step before the first `type`, or the sign-in
screen is not drawn yet. A drive seeds the app's randomness (seed 1 unless told otherwise), so two drives with the same
seed send the same request id, and the session answers the second prompt with the first one's receipt: it never
arrives. Give every drive that sends a prompt or presses Start a seed of its own:

```sh
AGENT_URL=$BASE pnpm app:agent --seed "$(date +%s)" "clock +2000 real" "type token-input $TOKEN" "tap token-save" \
  "clock +3000 real" "tap conversation-1" "clock +2000 real" "type composer Reply with the single word: ok" \
  "tap send" "clock +25000 real" tree reload "clock +4000 real" tree
AGENT_URL=$BASE pnpm app:agent "clock +2000 real" "type token-input $TOKEN" "tap token-save" "clock +3000 real" \
  "tap tab-activity" "clock +2000 real" tree
```

Pass: after `tap send` the transcript holds the message and then an entry with the text `ok`; after `reload` the same
transcript returns with no `token-input`; the Activity tree shows `Running` rows (`task-conversation-<id>`) while a work
item runs, and tapping one opens the conversation that task belongs to. The tab bar is off screen inside a conversation
at this width, so open Activity from the list. An item waiting for review or an answer is listed under Needs you
(`need-i-<conversation>`), not under Conversations. The printed command line holds the token; keep that output out of
anything shared.

The main chat pins one decision at a time, the first proposal (`decision-title`, `decision-go` for Start,
`decision-later` for Later); the next shows once that one is started. The Worker's log also carries every
`Client reported a failure` the app sent; read it after a drive.

A native build proves the same steps on macOS and the iOS Simulator. On a Mac with Xcode 27.1 or newer, in `app/`, with
`EXACT=<checkout>`, `AGENT_URL=$BASE`, `AGENT_SOCKET_URL=${BASE/http/ws}` and `EXACT_FEEDBACK=0`. The checkout needs
its dependencies (`pnpm install` at its root) before `mac` or `ios` builds. To reach a local Worker from the Mac, keep
`ssh -R <port>:localhost:<port> <mac>` open for the build and every drive; `$BASE` is then `http://localhost:<port>`
on the Mac too.

```sh
rustup target add aarch64-apple-ios-sim            # once, in the Exact checkout (its pinned toolchain)
bun exact.mjs mac && bun exact.mjs ios
bun exact.mjs agent macos --live "clock data" tree "type token-input $TOKEN" "tap token-save" "clock data" tree
bun exact.mjs agent macos --live --seed "$(date +%s)" "clock data" "clock +3000 real" "tap conversation-1" \
  "clock +2000 real" "type composer Reply with the single word: ok" "tap send" "clock data" "clock +20000 real" tree
```

A native drive keeps its `default` store between drives, so the token saved by the first drive signs the second one
in. Exact refuses to start an empty store (`--reset-storage`, a new `--storage`) while anything answers at
`AGENT_URL`, which a live Worker always does, so drive with the kept store. For iOS, replace `macos --live` with
`ios --chrome agent`. Pass: the last `tree` holds an entry with the text `ok`. `logs` prints the socket's address with
its `?token=`; keep that output out of anything shared.
