# Why a request was accepted

Start an item by an issue comment from an allow-listed author, then one from the web chat:

```sh
gh issue comment "$ISSUE" --repo "$GITHUB_REPO" --body "@$BOT_LOGIN please fix this"
```

In the chat (Access signed in on production; on the verify copy `?token=` with a device token, see
[device-tokens.md](device-tokens.md)), ask the agent to start work on a request of your own.

Open each item's conversation in the web UI (its row under Needs you, Conversations or Done) and read the line beside its issue and pull request.

Pass: the issue item says `Asked by <author> on GitHub, allowed by the allow list`; the chat item says
`Asked by <your Access email> on the chat, allowed by chat access`; `admin token` replaces the email when the token
authorized the socket. An item opened from a proposal says `Proposed by triage, approved by <by> on the chat`. An
item without a grant shows no line. `pnpm app:test` checks an explicit and a triage-approved grant over the fixed backend (`app/server/fixture.ts`).
