# Chat API authorization

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$AGENT_URL/api/sessions"
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/sessions"
```

Pass: `401`, then `201`.
