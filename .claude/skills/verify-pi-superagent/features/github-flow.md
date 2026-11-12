# GitHub mention to pull request

Needs a test repository with `.pi/superagent.yml`, the bot invited with write access, and the webhook pointing at the
deployed agent Worker (see the README's "Serve a repository").

```sh
R=<owner>/<test-repo>; BOT=<bot-login>
N=$(gh issue create -R $R --title "greet() misspells Hello" --body "The test fails." | grep -o '[0-9]*$')
gh issue comment $N -R $R --body "@$BOT please fix the typo in src/greet.js so the test passes."
# wait a minute or two
gh api repos/$R/issues/$N/comments --jq '.[] | "["+.user.login+"] eyes="+(.reactions.eyes|tostring)+" "+(.body|split("\n\n<!--")[0])'
gh pr list -R $R --head superagent/$N --json url,author
```

Pass:

1. The asking comment carries one eyes reaction from the bot.
2. The bot's only comment is `✅ PR: <url>`, and the pull request from `superagent/<issue>` is authored by the bot.
3. A second mention on the same issue ends in `✅ Updated the PR: <same url>` and adds a commit to that pull request.
4. An unallowed author or a comment without the mention gets nothing: the delivery's response body (repository
   Settings, Webhooks, Recent Deliveries) says `skipped: …` with the reason.
5. Redelivering a delivery answers `duplicate` and adds no comment.
6. Closing the issue answers `closed`.

7. A write collaborator not on the allow list who mentions the bot gets one reply saying why (a second mention adds none); an author without write access gets nothing.

With `allowWriters: true` in `.pi/superagent.yml`, check 4 needs an author without write access.
