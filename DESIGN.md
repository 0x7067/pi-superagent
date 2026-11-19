# pi-superagent design

pi-superagent is a repository workspace for directing and inspecting agent work. Its visual cues follow the job:
each repository opens its own workspace, setup shows the active checkpoint, and work that needs a person leads the queue.

## Color and type

Use warm charcoal and ivory in dark appearance and warm paper and ink in light appearance. Orange identifies the
selected action or conversation. Amber indicates work waiting for a person. Crimson identifies failure. Pair status
colors with readable text. The hosted setup starts in dark appearance. The workspace follows the system appearance.

Geist carries headings and workspace text. Hosted setup uses the system sans for forms and explanations.
Use monospace for code, commands, and device credentials. Give filenames and repository names room to wrap.

## Screens

- On desktop, the instance directory and setup use two columns. The title, Create instance action, or setup progress
  sits on the left. Repository links and the active form sit on the right. On a phone these regions stack in
  the same order, with setup checkpoints across the top.
- Give every repository the same row style. Show a setup status when a repository is connected and still needs
  configuration.
- Keep workspace search and navigation together. An active conversation uses a tinted row and a matching icon.
  Pending work sits above the conversation list. Activity and account sheets use the same surfaces and status colors.
- Give each conversation a readable text measure. Work steps open inline so their place in the conversation stays
  clear. Use native navigation, sheets, and keyboard interaction on iOS and macOS.

## Sources

Hosted screen tokens live in `src/onboarding-tokens.css`. Workspace tokens live in `app/app.forma`. Both use
the same dark canvas, text, and accent roles.
