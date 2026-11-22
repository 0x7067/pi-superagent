# pi-superagent design

pi-superagent is a person's workspace of bots, for directing and inspecting their work. Its visual cues follow the
job: the app opens on the person's own bots, a new workspace's first bot greets them, and work that needs a person leads
the queue.

## Color and type

Use warm charcoal and ivory in dark appearance and warm paper and ink in light appearance. Orange identifies the
selected action or conversation. Amber indicates work waiting for a person. Crimson identifies failure. Pair status
colors with readable text. The workspace follows the system appearance.

Geist carries headings and workspace text.
Use monospace for code, commands, and device credentials. Give filenames and repository names room to wrap.

## Screens

- A new workspace's main bot greets its person in its own voice, as a reply reads, with a few first tasks as quiet
  rows under it: tapping one puts it in the composer to change and send. The greeting leaves once the conversation
  starts.
- The list of a person's workspaces, at `/` once they come back to it, gives every workspace the same row style, the
  repository's among them, with New workspace under them.
- Keep workspace search and navigation together. An active conversation uses a tinted row and a matching icon.
  Pending work sits above the conversation list. Activity and account sheets use the same surfaces and status colors.
- Give each conversation a readable text measure. Work steps open inline so their place in the conversation stays
  clear. Use native navigation, sheets, and keyboard interaction on iOS and macOS.

## Sources

Workspace tokens live in `app/app.forma`.
