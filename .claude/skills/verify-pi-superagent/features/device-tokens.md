# Device tokens

A script acts as a named person with a device token. The Worker admits a token only while its id is in the device
directory (`src/devices.ts`), so a token signed offline is refused. `POST /api/tokens` records and signs one, but only
for an Access sign-in, and the local Worker has no Access. `mint-device-token.mjs` therefore calls the route's own
`issuePersonToken` against the running local Worker's device directory, through Miniflare's dev registry, with
`PERSON_TOKEN_SECRET` from `.dev.vars`. Run it from the repository root while `pnpm dev` runs. It prints the token
alone; the arguments are the email (default `ada@example.com`) and the label the person's devices list shows (default
`verify`). Minting through Access is checked on production.

```sh
MINT=.claude/skills/verify-pi-superagent/mint-device-token.mjs
T=$(node $MINT); R=$(node $MINT ada@example.com "Revoked laptop")
RID=$(node -p 'JSON.parse(Buffer.from(process.argv[1].slice(4).split(".")[0], "base64url")).jti' "$R")
H="Authorization: Bearer"
curl -s -w ' %{http_code}\n' -H "$H $T" "$AGENT_URL/api/identity"
curl -s -o /dev/null -w '%{http_code}\n' -H "$H $T" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -H "$H ${T/pst_e/pst_f}" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H "$H $ADMIN_TOKEN" "$AGENT_URL/api/devices/$RID"
curl -s -w ' %{http_code}\n' -H "$H $R" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "$H $T" "$AGENT_URL/api/tokens"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "$H $ADMIN_TOKEN" "$AGENT_URL/api/tokens"
AGENT_URL=$AGENT_URL ADMIN_TOKEN=$T node scripts/live-chat.mjs "Reply with the single word ok"
```

The tampered token changes the payload's first character, so its signature never matches; changing the last character
can leave the signature's bytes unchanged. `live-chat.mjs` sends `ADMIN_TOKEN` in the socket's `?token=`, so a device
token works in its place. A token signed offline without an id (`jti`) is still admitted as an older device, but that
path ends once the person's older devices are revoked and may be removed; do not build a recipe on it.

Pass: `{"username":"ada"} 200`; `200`; `401` for the tampered token; `200` for revoking `$R` with the admin token, then
`{"error":"This device was signed out"} 401` for `$R`; `403` for minting with a device token and `403` with the admin
token. The script prints `session repo`, the prompt, and `[main] assistant: ok`. Chat prompts are labelled by the
`?username=` query (`[verify]`); the verified email travels in a header and names the person a turn answers.

If the script fails with `Could not record the device`, `pnpm dev` is not running, or the running one is not this
checkout's `env.verify` (Worker `pi-superagent-verify`).
