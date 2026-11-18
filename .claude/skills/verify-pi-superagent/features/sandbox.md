# Nimbus sandbox

Nimbus runs in the sandbox Worker, which the agent binds by `script_name`; a subagent's tools reach it. Drive it
through one:

```sh
AGENT_URL=… ADMIN_TOKEN=… node scripts/live-chat.mjs \
  "Spawn one background subagent labelled probe. It must run each of these in its sandbox with tools.bash inside Code Mode and report each command's exact output and exit code: node --version; git --version; nimbus install python3; python3 -c 'print(6*7)'; printf hi > probe.txt && cat probe.txt; git init -q repo && cd repo && printf x > a && git add a && git -c user.name=p -c user.email=p@x commit -qm one && git log --oneline. Then tell me the results."
```

Pass, in the `[sub <n>]` Code Mode results: `node --version` prints `v22…` and `git --version` names `isomorphic-git`;
`nimbus install python3` fetches `[cpython]` files from the runtime cache and ends ready; `python3` prints `42`; the
file reads back `hi`; `git log --oneline` shows the commit `one`. `python3` before `nimbus install python3` answers
`command not found` with an install hint: Nimbus installs Python on request, not on first use.
