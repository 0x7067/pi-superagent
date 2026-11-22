# Nimbus sandbox

Nimbus runs in the sandbox Worker, which the agent binds by `script_name`; a subagent's tools reach it. Drive it
through one:

```sh
AGENT_URL=… ADMIN_TOKEN=… node scripts/live-chat.mjs \
  "Spawn one background subagent labelled probe. It must run each of these in its sandbox with tools.bash inside Code Mode and report each command's exact output and exit code: node --version; git --version; python3 -c 'print(6*7)'; printf hi > probe.txt && cat probe.txt; git init -q repo && cd repo && printf x > a && git add a && git -c user.name=p -c user.email=p@x commit -qm one && git log --oneline. Then tell me the results."
```

Pass, in the `[sub <n>]` Code Mode results: `node --version` prints `v22…`, `git --version` names
`isomorphic-git`, and the first `python3` command prints `42` without an install step. The file reads back `hi`,
and `git log --oneline` shows the commit `one`. Run this in a fresh sandbox so the Python check proves that the
profile prepares its runtime before the first command.
