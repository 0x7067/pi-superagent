# Device tokens

A script acts as a named person with a signed token. The local Worker and the verify copy have no Access, so the token
is built offline, from the repository root, with their `PERSON_TOKEN_SECRET` (`.dev.vars` locally); minting through
Access (`POST /api/tokens` with an Access sign-in) is checked on production.

```sh
mint() { bun -e 'import { issuePersonToken } from "./src/auth.ts"; console.log((await issuePersonToken(process.argv[1], "ada@example.com", Number(process.argv[2]))).token)' "$PERSON_TOKEN_SECRET" "$1"; }
NOW=$(date +%s); T=$(mint $NOW); OLD=$(mint $((NOW-100*86400)))
H="Authorization: Bearer"
curl -s -w ' %{http_code}\n' -H "$H $T" "$AGENT_URL/api/identity"
curl -s -o /dev/null -w '%{http_code}\n' -H "$H $T" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -H "$H ${T/pst_e/pst_f}" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -H "$H $OLD" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "$H $T" "$AGENT_URL/api/tokens"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "$H $ADMIN_TOKEN" "$AGENT_URL/api/tokens"
AGENT_URL=$AGENT_URL ADMIN_TOKEN=$T node scripts/live-chat.mjs "Reply with the single word ok"
```

`issuePersonToken` takes the time in seconds. The tampered token changes the payload's first character, so its
signature never matches; changing the last character can leave the signature's bytes unchanged. `live-chat.mjs` sends
`ADMIN_TOKEN` in the socket's `?token=`, so a device token works in its place.

Pass: `{"username":"ada"} 200`; `200`; `401` for the tampered token; `401` for the one issued 100 days ago; `403` for
minting with a device token and `403` with the admin token. The script prints `session repo`, the prompt, and
`[main] assistant: ok`. Chat prompts are labelled by the `?username=` query (`[verify]`); the verified email travels in
a header and shows in work item grants ([grant.md](grant.md)).
