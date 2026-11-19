# Why a request was accepted

Start an item by an issue comment from an allow-listed author ([github-flow.md](github-flow.md)), then one from the
chat with a device token ([device-tokens.md](device-tokens.md)), which names a GitHub login so the agent does not stop
to ask for it:

```sh
AGENT_URL=$AGENT_URL ADMIN_TOKEN=$T node scripts/live-chat.mjs \
  "Start a work item for a request of my own, with no issue: add one line 'Run npm test to check greet.' at the end of README.md. My GitHub login is <login>."
```

Pass: the main agent calls `work_item_start` and it answers `Started c<n> "…"`; the pull request comes from
`superagent/chat-<n>`, and no issue gets a comment.

Open each item's conversation in the web UI (its row under Needs you or Conversations; a finished item sits under the
collapsed `Done`) and read the line beside its issue and pull request, or drive it ([ui.md](ui.md)) and read
`item-grant` in the tree.

Pass: the issue item says `Asked by <author> on GitHub, allowed by the allow list`; the chat item says
`Asked by <the token's email> on the chat, allowed by chat access`, or `admin token` in place of the email when the
admin token authorized the socket. An item started from a triage proposal ([slack.md](slack.md), or a new issue with
`triage: propose`) says `Proposed by triage, approved by <the same> on the chat`. An item without a grant shows no line.
`pnpm app:test` checks an explicit and a triage-approved grant over the fixed backend (`app/server/fixture.ts`).
