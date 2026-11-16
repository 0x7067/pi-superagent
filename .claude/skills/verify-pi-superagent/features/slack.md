# Slack requests

Drive this on the local Worker, or on a deployed copy, with signed synthetic events and a stand-in Slack API, so no real
workspace is needed. Set `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN=xoxb-test` and `SLACK_API_URL=$STANDIN` in
`.dev.vars` (restart `pnpm dev`) or as the copy's secrets, and map a user
in `.pi/superagent.yml` (`slack: {users: {U1: <allowed login>}}`). `$STANDIN` is any endpoint that answers
`GET /conversations.replies` with `{"ok":true,"messages":[]}` (the agent reads a thread before it replies, so a rerun
posts once) and `POST /chat.postMessage` with `{"ok":true,"ts":"1.1"}`, and records the request bodies.

Sign and send an event (the timestamp must be within 5 minutes of now):

```sh
BODY='{"type":"event_callback","event_id":"Ev1","team_id":"T1","event":{"type":"app_mention","channel":"C1","user":"U1","text":"<@UBOT> fix the typo in the README","ts":"100.1"}}'
TS=$(date +%s)
SIG="v0=$(printf 'v0:%s:%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SLACK_SIGNING_SECRET" -hex | sed 's/^.* //')"
curl -sS -X POST "$AGENT_URL/api/slack/events" -H "X-Slack-Request-Timestamp: $TS" -H "X-Slack-Signature: $SIG" -d "$BODY"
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

## Channel triage

Set `triage: true` in `.pi/superagent.yml`. Send a signed `message` event (`"type":"message","channel_type":"channel"`,
a new event id, `ts` `200.1`, no `thread_ts`) from the mapped, allowed user, with text that states a small concrete
change and mentions nobody. Send it again, and a copy with another event id and the same `ts`. Send one with
`thread_ts` set to another value, and one from an unmapped user.

Pass: the main chat (`/sessions/repo`) pins one decision, `Start "<the message's first line>"?`, also listed under Needs
you; the stand-in has recorded no `chat.postMessage`. Press Start: the main agent starts it, the item's conversation
shows `Proposed by triage, approved by <the device token's email> on the chat`, and when the worker ends the stand-in
has recorded one `chat.postMessage` for `C1` with `thread_ts` `200.1`. The decision is gone. With triage off, the same
message creates nothing.
