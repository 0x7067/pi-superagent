# Chat API authorization

With Cloudflare Access in front of the Worker (production only; the verify copy has none, so run this after merge):

```sh
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "$AGENT_URL/api/sessions"
curl -s -w ' %{http_code}\n' -X POST -d '{}' "$AGENT_URL/api/github/webhook"
```

Pass: `302` to the team's `cloudflareaccess.com` login; `200`; `{"error":"invalid signature"} 401` (the webhook path
bypasses Access and the Worker checks GitHub's signature).

Without Access (the verify copy):

```sh
curl -s -o /dev/null -w '%{http_code}\n' "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
```

Pass: `401`, then `200`, then `405` (the chat creates no session: the one session is the repository's).

On the copy `POST /api/tokens` with `ADMIN_TOKEN` answers `403` (only an Access sign-in mints a device token).
