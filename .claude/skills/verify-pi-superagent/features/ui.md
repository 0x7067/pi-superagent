# The web app (Exact)

The interface is the Exact app in `app/`, built for one backend address and served by the Worker as static assets.
`pnpm run deploy:verify` builds it for the copy's address.

## Drive it

`$BASE` is the copy's URL and `$TOKEN` a device token (see `device-tokens.md`); the copy has no Cloudflare Access in
front, so the app asks for the token on first load.

```sh
curl -s -o /dev/null -w '%{http_code}\n' $BASE/                 # 200, the app's index.html
curl -s -o /dev/null -w '%{http_code}\n' $BASE/sessions/any     # 200, the same page (deep link)
curl -s $BASE/app.version.json                                  # the build that is live
```

In a browser at `$BASE`:

1. The token screen shows. Paste `$TOKEN`; the session list replaces it and the header names the token's person.
2. Create a session; the address becomes `/sessions/<id>` and the status reads Connected.
3. Send `Reply with the single word: ok`; the message appears at once, then the answer streams in.
4. Reload; the same session and transcript return with no token prompt.
5. Open the activity panel; it lists the conversation, and choosing one closes the panel.

Pass: every step shows what it says, and the browser console holds no error.

A native build proves the same steps on macOS and the iOS Simulator (on a Mac with Xcode 27.1 or newer, in `app/`,
with `AGENT_URL=$BASE AGENT_SOCKET_URL=${BASE/https/wss}`): `bun exact.mjs mac --run`, `bun exact.mjs ios --run`, then
`bun exact.mjs agent ios tree` to read the screen.
