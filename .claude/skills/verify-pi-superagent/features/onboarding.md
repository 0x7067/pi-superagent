# First-run workspace and bots

Start at the site's root in a fresh browser. On permanent staging, sign in through Cloudflare Access with a
Ravn account. The local Worker instead accepts a device token. Use an account with no workspaces for the
first-run case and keep existing staging workspaces intact.

1. The app creates a workspace, opens its first bot and shows how to give it a first task. The first-run
   flow needs no GitHub repository, GitHub App or model setup.
2. Choose or type a first task. Send `Reply with the single word: ok` and confirm the reply appears. Reload
   and confirm the workspace, bot and transcript return together.
3. Create a second bot, give it a name and a first task, and verify only its own transcript changes.
4. Confirm the workspace menu can open the repository's workspace when one is served. Open an old
   `/chat/1` bookmark and confirm it reaches the same repository chat.
5. Delete only the test workspace created by this run and confirm it is gone from the directory. The app
   returns to the workspace list.

Record the app version, device or viewport and evidence of what the browser actually showed. Keep sign-in
codes and device tokens out of evidence.
