# Evidence for the session supervisor (chat-48)

A pair of real captures of the same screen, scenario, viewport and theme, one from each revision.

- `activity-before.png` — the Activity & schedules sheet at `e67903e` (the commit this branch started from).
- `activity-after.png` — the same sheet at the head of the pull request.

Command, run in each checkout: `pnpm app:shot s-activity activity.png "resize 1280x840" "tap background-pulse" "clock +100"`.

The two files are byte-identical (sha256 below): the change only keeps the session's own supervisor task out of the
Activity sheet, and the sheet the fixture draws holds no such task, so nothing a person sees differs.
9d9d909a02292ad5e06f963453857aac8317f520058628ca66ee97f450377fc1  activity-after.png
9d9d909a02292ad5e06f963453857aac8317f520058628ca66ee97f450377fc1  activity-before.png
