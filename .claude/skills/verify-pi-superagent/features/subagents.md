# Background subagents

```sh
AGENT_URL=… ADMIN_TOKEN=… node scripts/live-chat.mjs \
  "Spawn one background subagent labelled hello to do this: clone https://github.com/octocat/Hello-World into the sandbox and report the exact README text. Then tell me what it found."
```

The run writes in the main conversation, as a person does, and prints only what follows its start.

Pass, in the `[main]` lines, in this order:

1. `assistant:` calls `subagent_spawn`, `toolResult:` answers `Spawned sa1 (running). …`, and the assistant replies
   before any result exists.
2. Milestones the subagent sends with `report_to_parent` may arrive as `user: [subagent sa1 · hello] ready: …` (or
   `progress:`); they start no turn.
3. `user: [subagent sa1 · hello] done:` arrives with the result (`Hello World!`) and ends with
   `Full log: subagent_result id=sa1 log=true`.
4. A final `assistant:` line summarizes it: the report woke the main agent.

Under `--- subagent conversation <n>`, the `[sub <n>]` lines show a `codemode` call with `tools.bash` to run
`git clone` and a successful script result. Neither appears under `[main]`. A direct `report_to_parent`, if the
subagent sends one, remains a separate tool call.
