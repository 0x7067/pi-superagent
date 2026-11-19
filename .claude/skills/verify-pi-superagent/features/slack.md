# Slack requests

Drive this on the local Worker, or on a deployed copy, with signed synthetic events and a stand-in Slack API, so no real
workspace is needed. Set `SLACK_SIGNING_SECRET` (any value), `SLACK_BOT_TOKEN=xoxb-test` and `SLACK_API_URL=$STANDIN`
in `.dev.vars` (restart `pnpm dev`) or as the copy's secrets. The Worker reads `.pi/superagent.yml` from the test
repository's base branch on GitHub, so commit there `slack: {users: {U1: <allowed login>, U3: <a login not in allow>}}`,
and put the file back when the campaign ends. Logins show lowercased.

`$STANDIN` is any endpoint that answers `GET /conversations.replies` with `{"ok":true,"messages":[]}` (the agent reads a
thread before it replies, so a rerun posts once) and `POST /chat.postMessage` with `{"ok":true,"ts":"1.1"}`, and
records each request. These are the only Slack methods the Worker calls. A few lines of Bun do it:

```ts
// bun standin.ts requests.jsonl 8899
import { appendFileSync } from "node:fs";
Bun.serve({
  port: Number(process.argv[3]),
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    appendFileSync(
      process.argv[2],
      JSON.stringify({
        method: req.method,
        path: url.pathname,
        query: url.search,
        body: await req.text(),
      }) + "\n",
    );
    return Response.json(
      url.pathname.endsWith("chat.postMessage")
        ? { ok: true, ts: "1.1" }
        : { ok: true, messages: [] },
    );
  },
});
```

Sign and send an event (the timestamp must be within 5 minutes of now); each answer is a JSON `result`:

```sh
send() { TS=${2:-$(date +%s)}
  SIG="v0=$(printf 'v0:%s:%s' "$TS" "$1" | openssl dgst -sha256 -hmac "$SLACK_SIGNING_SECRET" -hex | sed 's/^.* //')"
  curl -sS -w ' %{http_code}\n' -X POST "$AGENT_URL/api/slack/events" -H "X-Slack-Request-Timestamp: $TS" -H "X-Slack-Signature: $SIG" -d "$1"; }
send '{"type":"event_callback","event_id":"Ev1","team_id":"T1","event":{"type":"app_mention","channel":"C1","user":"U1","text":"<@UBOT> add one line Slack works. at the end of README.md","ts":"100.1"}}'
```

Then send the same body again, and the `message` twin (`"type":"message","channel_type":"channel"`, event id `Ev2`,
same `ts`). Send a mention from an unmapped user id twice (new event ids and `ts`), one from `U3`, one with `#99999`,
one with `#<issue of a work item>` in another channel, and a `message` with `"subtype":"message_changed"`. Once the
first item has replied, send a plain `message` from `U1` with `"thread_ts":"100.1"`.

Pass:

1. A bad signature or a timestamp older than 5 minutes gets `{"error":"invalid signature"} 401`; a signed
   `url_verification` body gets its challenge back; a valid event gets 200 at once.
2. The mention answers `opened` and opens one item without an issue (branch `superagent/chat-N`); its line in the web
   UI reads `Asked by <login> on Slack, allowed by the allow list`. The redelivery and the twin answer `duplicate`.
3. When the worker ends, the stand-in has recorded exactly one `chat.postMessage` for `C1` with `thread_ts` `100.1`
   and `✅ PR: <url>`, and the repository has no new comment from the agent.
4. The unmapped user gets one explanation (`refused: user not mapped`), and none on a second mention in that channel.
   `U3` gets one explanation that only people under `allow` can ask (`refused: user not allowed`). `#99999` answers
   `refused: issue-not-found` and posts `Issue #99999 was not found in <repo>.` The subtype answers
   `ignored: message subtype`.
5. A mention with `#<issue>` works that issue on `superagent/<issue>` (`continued` when the issue already has an item)
   and replies in its own thread. The plain reply in the item's thread answers `continued` and ends in one
   `✅ Updated the PR: <url>` in that thread.

## Channel triage

Set `triage: propose` in `.pi/superagent.yml`. Send a signed `message` event (`"type":"message","channel_type":"channel"`,
a new event id, `ts` `200.1`, no `thread_ts`) from the mapped, allowed user, with text that states a small concrete
change and mentions nobody. Send it again, and a copy with another event id and the same `ts`. Send one with
`thread_ts` set to another value, and one from an unmapped user.

Pass: the first answers `triage: assessing`, the two repeats `triage: duplicate`, the thread reply
`ignored: reply in a thread without a work item` and the unmapped user `ignored: author not allowed`. Needs you lists
`Start "<the message's first line>"?` with `Main chat · proposed from Slack`, and the main chat (`/chat/1`) pins it
once it is the first open proposal there; the stand-in has recorded no `chat.postMessage`. Press Start (drive it with
a seed of its own, [ui.md](ui.md)): the main chat gets `Start the work proposed from Slack, reference slack:C1:200.1.`,
the main agent starts it (`Started c<n>`), the item's conversation shows
`Proposed by triage, approved by <the device token's email> on the chat`, and when the worker ends the stand-in has
recorded one `chat.postMessage` for `C1` with `thread_ts` `200.1`. The decision is gone. With triage off, the same
message creates nothing.
