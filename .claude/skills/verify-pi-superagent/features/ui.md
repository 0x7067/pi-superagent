# The web app (Exact)

The interface is the Exact app in `app/`, built for one backend address and served by the Worker as static assets.
`pnpm run deploy:verify` builds it for the copy's address.

## Drive it

`$BASE` is the copy's URL and `$TOKEN` a device token (see `device-tokens.md`); the copy has no Cloudflare Access in
front, so the app asks for the token on first load.

```sh
curl -s -o /dev/null -w '%{http_code}\n' $BASE/                 # 200, the app's index.html
curl -s -o /dev/null -w '%{http_code}\n' $BASE/sessions/repo    # 200, the same page (deep link)
curl -s $BASE/app.version.json                                  # the build that is live
```

In a browser at `$BASE`:

1. The token screen shows. Paste `$TOKEN`; the repository's session opens (the only session there is), no name prompt shows and the header names the repository.
2. The address is `/chat/1` (a phone-width window stays on the list at `/`; open Main chat there) and no connection line shows. There is no way to create another session.
3. Send `Reply with the single word: ok`; the message appears at once, then the answer streams in.
4. Reload; the same session and transcript return with no token prompt.
5. Open the Activity tab; it lists what runs, waits and is scheduled, and choosing a task opens its conversation in the Chats tab.

Pass: every step shows what it says, and the browser console holds no error.

A native build proves the same steps on macOS and the iOS Simulator. On a Mac with Xcode 27.1 or newer, in `app/`, with
`EXACT=<checkout>`, `AGENT_URL=$BASE` and `AGENT_SOCKET_URL=${BASE/https/wss}`:

```sh
rustup target add aarch64-apple-ios-sim            # once, in the Exact checkout (its pinned toolchain)
bun exact.mjs mac && bun exact.mjs ios
bun exact.mjs agent macos --storage v1 --reset-storage --live "clock data" tree "type token-input $TOKEN" "tap token-save" "clock data" tree
bun exact.mjs agent macos --storage v1 --live "clock data" "clock +3000 real" \
  "type Message Reply with the single word: ok" "tap send" "clock data" "clock +15000 real" tree
```

For iOS, replace `macos --live` with `ios --chrome agent`. Pass: the last `tree` holds an Assistant entry with the text `ok`.
`logs` prints the socket's address with its `?token=`; keep that output out of anything shared.
