# Design: pi-superagent

The locked system. Every Hallmark run reads this first and pages share it. Change it on purpose; the file is the rule.

## System

- Genre: modern-minimal
- Shape of the first page: app screen (a signage band over a board of work and the open conversation)
- Theme: Wayfind (platform by day, night by `prefers-color-scheme`), set in the system monospace because no web font loads
- Axes: light/mono/cool · posture: committed
- Idea: the session page is a station sign. One sentence, the bottom line, is the largest thing on it; gold paints it, and only it and what it counts, when something waits for a person.

## Tokens

`src/client/tokens.css` is the source of truth. The roles:

```css
:root {
  --color-paper: oklch(95.5% 0.006 250);
  --color-paper-2: oklch(91% 0.009 250);
  --color-paper-3: oklch(99.5% 0.005 250);
  --color-ink: oklch(16% 0.014 262);
  --color-ink-2: oklch(29% 0.014 262);
  --color-muted: oklch(47% 0.016 260);
  --color-rule: oklch(80% 0.011 250);
  --color-accent: oklch(51% 0.22 264);
  --color-accent-ink: oklch(99.5% 0.003 250);
  --color-focus: oklch(51% 0.22 264);
  --color-signal: oklch(81% 0.16 82);
  --color-on-signal: oklch(16% 0.014 262);
  --font-display:
    "Chivo Mono", ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace;
  --font-body: var(--font-display);
  --radius-card: 0;
  --radius-pill: 999px;
  --rule-hair: 1px;
  --rule-bar: 2px;
  --shadow-card: none in use;
}
```

The spacing scale, the type scale, the easings and the durations are the scaffold's and live in `tokens.css`. The night colourway re-derives the paper, ink, rule and cobalt there; the hues never move.

## Roles

- Gold (`--color-signal`) is for what waits for a person and nothing else: the bottom line when it counts waiting work, the "Waits for you" group head and rows, and the status cells of needs-you, failed, done and proposed work. Text on gold is always `--color-on-signal`.
- Cobalt (`--color-accent`) is for what is live and for the primary action. Everything calm uses ink, paper and cobalt.
- A person is a square in one of eight line colours (`--line-0` to `--line-7`, none gold or cobalt) with their initials, picked from their name; the viewer reads "you" in words beside theirs.
- Status is always a word in a cell. Fill says whether it waits on a person: filled gold waits, outlined cobalt runs, dashed queues, bare closes.

## Controls

- Primary: cobalt fill · square · 40px (44px on touch)
- Secondary: transparent, 2px ink border · square · same height
- Inputs: square, 2px ink border on paper-3; focus is a 2px cobalt ring offset 2px, inset where a scroller would clip it

## Motion

- Character: severe; colour changes in `steps(1)`, the phone board slides in with `transform` only, nothing loops; under reduced motion everything ends at once.

## Exports

`src/client/tokens.css` in this project. Tailwind, DTCG or shadcn blocks are added here on request, per `export-formats.md`.
