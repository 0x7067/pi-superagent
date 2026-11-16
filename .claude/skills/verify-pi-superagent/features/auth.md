# Chat API authorization

Without Access (the local Worker or the verify copy):

```sh
curl -s -o /dev/null -w '%{http_code}\n' "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
curl -s -w ' %{http_code}\n' -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/tokens"
curl -s -w ' %{http_code}\n' -X POST -d '{}' "$AGENT_URL/api/github/webhook"
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
curl -s -w ' %{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" -H "Upgrade: websocket" "$AGENT_URL/api/sessions/other"
```

Pass: `401`; `200`; `405` (the chat creates no session: the one session is the repository's);
`{"error":"Only a signed-in person can create a device token"} 403` (only an Access sign-in mints a device token;
without `PERSON_TOKEN_SECRET` it is `404`); `{"error":"invalid signature"} 401`; one session,
`{"sessions":[{"id":"repo","title":"<GITHUB_REPO>",…,"url":"/chat/1"}]}`; `{"error":"No such session"} 404`.

With Cloudflare Access in front (production only, after merge; the verify copy has none). Access sends a browser to
its sign-in on the app's pages and on `/api/tokens`, and lets `/api/sessions`, `/api/identity`, the webhook and Slack
through to the Worker, which checks the token itself. These requests change nothing:

```sh
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$AGENT_URL/"
curl -s -w ' %{http_code}\n' "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" "$AGENT_URL/"
curl -s -w ' %{http_code}\n' -X POST -d '{}' "$AGENT_URL/api/github/webhook"
```

Pass: `302` to the team's `cloudflareaccess.com` login; `{"error":"authentication required"} 401` from the Worker;
`200` with the service token; `{"error":"invalid signature"} 401`. A service token does not open `/api/sessions`:
Access adds no identity on a path it lets through, so scripts use the admin token or a device token there.
