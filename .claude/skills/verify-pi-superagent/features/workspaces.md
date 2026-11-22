# Workspaces without a repository

A person makes a workspace of their own, which serves no repository, and talks to its main bot on the workspace's
computer. On the local Worker, with the admin token (its workspaces belong to `admin:`):

```sh
W=$(curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"name":"Verify"}' "$AGENT_URL/api/workspaces" | jq -r .workspace.id)
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/workspaces"
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/workspaces/$W/sessions"
WORKSPACE=$W node scripts/live-chat.mjs \
  "Write the word ready into notes/check.txt on your computer, read it back, and tell me what it says. Also tell me whether you have a gh tool."
curl -s -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"text":"repo: acme/app"}' "$AGENT_URL/api/workspaces/$W/config"
```

Pass:

1. The `POST` answers a lowercase UUID; the list carries it with the title `Verify` and the URL `/ws/<id>?open=primary`.
2. Its sessions list has one session, `"id":"repo"`, titled `Verify`, with `"repo":""`.
3. The script prints `workspace <id>`; under `[main]`, a `codemode` call writes and reads `notes/check.txt`, and the
   answer says `ready` and that there is no `gh` tool. No line says the repository is the bot's own code.
4. The settings `PUT` answers `400` with "`repo` is not a setting".

In the app, `/ws/<id>/chat/1` opens the same main chat, and the workspace menu lists the workspace. On a deployment
with no `GITHUB_REPO`, the app opens on `Your workspaces` with `New workspace`.
