---
version: 1
slug: "app-app-contract"
primary_target: "app/app.contract"
related_targets: ["app/app.forma"]
---

# Surface brief: pi-superagent app (app/app.contract)

Mode: Operate. One Exact contract builds web, macOS and iOS.

Audience: the owner of a workspace of bots, opening the app between other work. Job: see what waits on them, act on it, talk to a bot, check running work, leave. Constraints: PHILOSOPHY.md (what waits comes first, a healthy state takes no space); 4.5:1 text; 44pt phone targets; reduced motion; native controls keep platform material; mono only for code. Behaviour is specified screen by screen in docs/app.md: read the screen's section before changing it, and keep what it specifies unless the owner changes it.

## Direction contract

THESIS: Claim and proof. Every thing a bot says it did is followed by the evidence of it (the command, its output, the draft), so trusting a bot costs one glance. Refuses the category default of a chat log where tool calls are noise and approvals are another card.

OWN-WORLD: One neutral scale with a slight green tint, near-black ink on near-white (dark: near-white on near-black), following the system appearance. Regions differ by fill, not lines; a hairline only where a fill cannot separate two things. Only what a person acts on is lifted by a shadow. One green accent used only where a person acts: what waits on you, Allow, the primary send. Red only for failure. Evidence sits in quiet proof insets. The platform typeface in sentence case; Ioskeley Mono only in proof. DESIGN.md holds the tokens.

STORY: The visitor sees what waits on them at the top of the sidebar, under Needs you; every bot row tells its state in one line; the row opens the bot's conversation, which shows its claims each with proof and the calls it waits on as a deck above the composer, answered there.

FIRST VIEWPORT: 300pt sidebar on its own fill (workspace switcher, search, Needs you rows, the bot sections with state lines). Right: sticky header with the bot's name and its details; 680pt reading column; reply, capsule caption, proof inset; approval card above the composer with Allow once as the only filled button.

FORM: digital-design-canon-monochrome-product-marketing challenger (competitive, chosen on re-roll 1); seed:8b210dc84a1118fc

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
