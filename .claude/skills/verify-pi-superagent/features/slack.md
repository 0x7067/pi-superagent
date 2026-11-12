# Slack requests

Drive this on a deployed copy with signed synthetic events and a stand-in Slack API, so no real workspace is needed.
Set `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN=xoxb-test` and `SLACK_API_URL=$STANDIN` on the deployment, and map a user
in `.pi/superagent.yml` (`slack: {users: {U1: <allowed login>}}`). `$STANDIN` is any endpoint that answers
`POST /chat.postMessage` with `{"ok":true,"ts":"1.1"}` and records the request bodies.

Sign and send an event (the timestamp must be within 5 minutes of now):

```sh
BODY='{"type":"event_callback","event_id":"Ev1","team_id":"T1","event":{"type":"app_mention","channel":"C1","user":"U1","text":"<@UBOT> fix the typo in the README","ts":"100.1"}}'
TS=$(date +%s)
SIG="v0=$(printf 'v0:%s:%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SLACK_SIGNING_SECRET" -hex | sed 's/^.* //')"
curl -sS -X POST "$URL/api/slack/events" -H "X-Slack-Request-Timestamp: $TS" -H "X-Slack-Signature: $SIG" -d "$BODY"
```

Then send the same body again, and the `message` twin (`"type":"message","channel_type":"channel"`, event id `Ev2`,
same `ts`). Send a mention from an unmapped user id, and one with `#<issue>` in the text.

Pass: a bad signature or an old timestamp gets 401; a `url_verification` body gets its challenge back; a valid event
gets 200 at once. The mention opens one item without an issue (branch `superagent/chat-N`), and its line in the web UI
reads `Asked by <login> on Slack, allowed by the allow list`. The redelivery and the twin start nothing more. When the
worker ends, the stand-in has recorded exactly one `chat.postMessage` for `C1` with `thread_ts` `100.1` and the PR
link, and the repository has no new comment from the agent. The unmapped user gets one explanation, and none on a
second mention. A mention with `#<issue>` works that issue on `superagent/<issue>`. A plain reply in the item's thread
from an allowed user becomes a follow-up request; one in another thread does nothing.
