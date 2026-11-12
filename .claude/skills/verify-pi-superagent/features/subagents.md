# Background subagents

```sh
AGENT_URL=… ADMIN_TOKEN=… node scripts/live-chat.mjs \
  "Spawn one background subagent labelled hello to do this: clone https://github.com/octocat/Hello-World into the sandbox and report the exact README text. Then tell me what it found."
```

Pass, in the `[main]` lines, in this order:

1. `assistant:` calls `subagent_spawn`, the tool answers `Spawned sa1 (running)`, and the assistant replies before any
   result exists.
2. `user: [subagent sa1 · hello] done:` arrives with the result (`Hello World!`).
3. A final `assistant:` line summarizes it: the report woke the main agent.

The `[sub …]` lines show the subagent's own tool calls (`bash` with `git clone`); none of them appear under `[main]`.
