---
name: pi-superagent
description: A session workspace where a lapis shell carries the work and gold marks only what waits for a person.
colors:
  ground: "oklch(96.8% 0.014 245)"
  paper: "oklch(99.2% 0.005 245)"
  ink: "oklch(24% 0.055 262)"
  ink-soft: "oklch(43% 0.05 260)"
  line: "oklch(87% 0.025 250)"
  line-strong: "oklch(76% 0.04 252)"
  azure: "oklch(46% 0.18 258)"
  azure-deep: "oklch(41% 0.18 258)"
  azure-wash: "oklch(94.5% 0.04 250)"
  on-azure: "oklch(98.5% 0.01 250)"
  focus: "oklch(46% 0.2 258)"
  lapis: "oklch(32% 0.13 265)"
  lapis-raised: "oklch(38% 0.14 264)"
  lapis-line: "oklch(46% 0.1 262)"
  on-lapis: "oklch(97% 0.014 250)"
  on-lapis-soft: "oklch(84% 0.05 255)"
  focus-on-lapis: "oklch(90% 0.09 225)"
  gold: "oklch(82.5% 0.162 86)"
  gold-ink: "oklch(25% 0.06 70)"
  gold-text: "oklch(45% 0.11 72)"
  rose: "oklch(50% 0.2 20)"
  rose-wash: "oklch(94.5% 0.04 20)"
  rose-band: "oklch(38% 0.15 20)"
  on-rose: "oklch(98% 0.01 20)"
  moss: "oklch(45% 0.11 160)"
typography:
  display:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "2.5rem"
    fontWeight: 700
    lineHeight: 1.12
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.005em"
  statement:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.875rem"
    fontWeight: 650
    lineHeight: 1.15
    letterSpacing: "-0.012em"
  title:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 700
  body:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 600
    letterSpacing: "0.02em"
  mono:
    fontFamily: "ui-monospace, SF Mono, Cascadia Mono, Liberation Mono, Menlo, monospace"
    fontSize: "0.8125rem"
    lineHeight: 1.45
rounded:
  xs: "1px"
  sm: "2px"
  md: "3px"
  lg: "4px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  xxl: "40px"
  xxxl: "64px"
components:
  button-primary:
    backgroundColor: "{colors.azure}"
    textColor: "{colors.on-azure}"
    rounded: "{rounded.md}"
    height: "2.5rem"
    padding: "0 1rem"
  button-primary-hover:
    backgroundColor: "{colors.azure-deep}"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "2.5rem"
    padding: "0 1rem"
  status-tile-waiting:
    backgroundColor: "{colors.gold}"
    textColor: "{colors.gold-ink}"
    rounded: "{rounded.sm}"
    size: "1.125rem"
  band:
    backgroundColor: "{colors.lapis}"
    textColor: "{colors.on-lapis}"
    padding: "0.75rem 1.5rem"
  rail:
    backgroundColor: "{colors.lapis}"
    textColor: "{colors.on-lapis}"
    width: "21rem"
  transcript-message-own:
    backgroundColor: "{colors.azure-wash}"
    rounded: "{rounded.lg}"
    padding: "0.75rem 1rem"
  prompt-field:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0.625rem 0.75rem"
---

# Design System: pi-superagent

## Overview

**Creative North Star: "The Lapis Apse"**

A mosaic dedication. In a Byzantine apse, gold tesserae are set only on what is sacred and the blue ground carries everything else. Here the gold is set only on what waits for a person. The shell is lapis azure in both schemes, the work surface is pale blue in light mode and deep ink-blue in dark, and the page refuses the grey sidebar-plus-chat default. The build lands the direction closely; the ground is blue rather than the lime-wash the direction names, so the hue reads as cool paper, not green.

The page is built for attention saved. One sentence in the band says what waits for a person. A healthy state takes no space: when nothing waits and nothing moves, the sentence is absent and the band is quiet. Teammates appear as small mosaics next to what they have open, never as photographs or initials in circles.

Density is moderate and even. Everything snaps to one module of 0.25rem, so the rail, the transcript and the prompt bar share one rhythm. Surfaces are flat. Depth comes from tone (lapis shell, paper panels, ground) and from 1px hairlines, not from shadow.

**Key Characteristics:**

- Lapis shell in both schemes; the band and the Work rail never turn grey.
- Gold means waiting for a person, and nothing else.
- Square tesserae are the only mark: status, person and product.
- Every size is a multiple of 0.25rem.
- Flat surfaces; no resting shadow.
- No external fonts, images or network requests; the stack is the system's own.

## Colors

A blue-only palette with one warm signal. Lapis and azure carry structure and action; gold is reserved for waiting; rose appears only when the connection is lost; moss marks a finished, settled state.

### Primary

- **Lapis Azure** (`oklch(46% 0.18 258)`, dark `oklch(80% 0.11 245)`): The one action colour: primary buttons, the focus-adjacent accent, the running tile and the assistant's marker. Pressed state is Pressed Azure (`oklch(41% 0.18 258)`).
- **Lapis Shell** (`oklch(32% 0.13 265)`, dark `oklch(26% 0.1 266)`): The band, the Work rail and the landing band. It is the shell that never changes colour between schemes except in tone.
- **Tessera Gold** (`oklch(82.5% 0.162 86)`): The fill of a waiting tile, the waiting band in its waiting tone, the waiting count and the proposal action. Ink sits on it.

### Secondary

- **Azure Wash** (`oklch(94.5% 0.04 250)`, dark `oklch(30% 0.07 262)`): The reader's own message and the quiet button's hover fill.
- **Raised Lapis** (`oklch(38% 0.14 264)`, dark `oklch(33% 0.12 265)`): The open row in the rail.
- **Disconnect Rose** (`oklch(50% 0.2 20)`, dark `oklch(76% 0.15 20)`): The disconnected state and failed tool runs.

### Tertiary

- **Gold Word** (`oklch(45% 0.11 72)`, dark `oklch(84% 0.15 88)`): The word of a waiting status, set in a darker gold so it reads on paper. Gold is never thin text except here.
- **Settled Moss** (`oklch(45% 0.11 160)`, dark `oklch(76% 0.13 160)`): A completed tool run.

### Neutral

- **Pale Paper** (`oklch(99.2% 0.005 245)`, dark `oklch(24.5% 0.055 264)`): Panels, the conversation header and the prompt bar.
- **Lime-wash Blue Ground** (`oklch(96.8% 0.014 245)`, dark `oklch(20% 0.05 264)`): The page ground and the field fill.
- **Deep Ink Blue** (`oklch(24% 0.055 262)`, dark `oklch(95.5% 0.012 250)`): Body text and headings.
- **Soft Slate Ink** (`oklch(43% 0.05 260)`, dark `oklch(77% 0.035 255)`): Secondary text, timestamps and the placeholder.
- **Hairline Blue** (`oklch(87% 0.025 250)`, dark `oklch(34% 0.06 262)`): Dividers and panel edges.
- **Field Blue Stroke** (`oklch(76% 0.04 252)`, dark `oklch(46% 0.08 260)`): Input, quiet button and tool-run outlines.

### Named Rules

**The Waits-Only Gold Rule.** Gold is spent only on what waits for a person: a needs-human, failed, proposed or done item. Its rarity is the signal; a gold control that starts work teaches the eye to ignore gold.

**The Lapis Shell Rule.** The band and the rail stay lapis in both schemes. Only a lost connection changes the band, to hatched rose.

## Typography

**Display Font:** Humanist system sans (Avenir Next, Seravek, Segoe UI Variable Text, Segoe UI, Gill Sans Nova, Candara, then the system sans)
**Body Font:** The same stack
**Label/Mono Font:** The same stack for labels; a system monospace stack (ui-monospace, SF Mono, Cascadia Mono, Menlo) for tool names and output only

**Character:** One humanist sans, set in tabular figures across the page so counts and times align. Weight does the work that size does elsewhere: 700 for titles, 650 for the bottom line, 600 for labels, 400 for reading.

### Hierarchy

- **Display** (700, 2.5rem at most, 1.12, -0.02em): The landing and join page title only.
- **Statement** (650, 1.875rem at most, 1.15, -0.012em): The bottom line in the band. The page's first read, set in the band and never repeated below it.
- **Headline** (700, 1.25rem, 1.25, -0.005em): The open conversation's title.
- **Title** (700, 1.0625rem): Activity and page section headings.
- **Body** (400, 1rem, 1.5): Transcript text and the prompt. Lines hold to about 68ch.
- **Label** (600, 0.8125rem, 0.02em tracking, sentence case): Rail group headings, status words, counts, times and facts. Waiting group heading steps up to 0.9375rem.
- **Mono** (0.8125rem, 1.45): Tool names, arguments and output.

### Named Rules

**The Tabular Facts Rule.** Counts, times and identifiers are tabular. A number never changes the width of the line it sits in.

## Layout

A fixed-width Work rail sits beside the open conversation. The rail is 21rem; the Activity panel adds 22rem when open. Below 75rem the Activity panel floats as a sheet of at most 26rem. Below 60rem the band stacks into two rows, the rail becomes a sheet that opens from a full-width Work switch, and the prompt bar stacks its field, send and typing rows.

The rhythm is one module of 0.25rem. Observed steps are 4, 6, 8, 10, 12, 16, 20, 24, 40 and 64px: the gaps between rows are 4px, the padding inside a row 8px and 12px, the transcript padding 24px, the band padding 12px by 24px. Content measures are fixed: transcript and prompt at 46rem, own messages at 38rem, message text at 68ch.

The transcript scrolls inside its column while the band, the rail and the prompt bar stay put. The body takes the full viewport height.

### The Module Rule

Every size, gap and padding is a multiple of 0.25rem. A value that is not a multiple does not belong to this system.

## Elevation & Depth

Flat. Surfaces are separated by tone: the lapis shell, the paper panel, the ground. Edges are 1px hairlines. Selection is an inset 1px ring, not a raised card. The only shadow is the overlay token, used on the Activity panel when it floats as a sheet below 75rem, and it is not a card shadow.

### Shadow Vocabulary

- **Overlay** (`box-shadow: 0 1px 2px oklch(24% 0.06 262 / 0.1), 0 6px 18px oklch(24% 0.06 262 / 0.08)`, dark `0 1px 2px oklch(10% 0.05 264 / 0.5), 0 8px 24px oklch(10% 0.05 264 / 0.35)`): The Activity sheet below 75rem. Nothing else.

### Named Rules

**The Flat-At-Rest Rule.** Surfaces are flat at rest. A shadow appears only for an overlay that sits above the page.

## Shapes

Corners are small and square-ish: 1px for a transcript marker, 2px for tiles and tags, 3px for controls, rows and fields, 4px for messages and sections. No circles and no pills. Marks are squares; the one arc is the queued glyph inside its square tile.

Borders are 1px. Focus is a 3px outline offset 2px, in azure on paper and in pale blue on lapis.

### The Square Tessera Rule

Marks are square tiles. Status, person and product marks are squares, never circles.

## Components

Components are plain and square. Action is azure; gold waits; lapis holds the shell.

### Buttons

- **Shape:** 3px corners, 2.5rem tall, 0 1rem horizontal padding (`rounded.md`, `height`).
- **Primary:** Azure fill, On-Azure text, 1px azure edge, 600 weight. Hover deepens by 5% lightness; press shifts 1px down.
- **Quiet:** Transparent with a Field Blue Stroke edge and Deep Ink text. Hover takes Azure Wash and an azure edge. On the rail it takes lapis text and a Lapis Seam edge.
- **Proposal action:** The one gold button, on a proposal row only. It is the one place where gold carries an action, because the proposal is what waits.
- **Disabled:** 45% opacity, not-allowed cursor.

### Status Tiles

- **Shape:** An 18px square with a 1.5 corner. Each status carries a glyph shape inside (question bar, cross, tick, diamond, bars, arc, dash) and a word.
- **Waits:** Gold fill, Gold Ink glyph, Gold Word text.
- **Running and queued:** Azure glyph on a 22% azure wash. Running breathes; queued holds still.
- **Closed:** Soft Slate Ink text, no tile emphasis.
- **Motion:** A waiting tile settles in over 0.32s when it first appears. Reduced motion removes it.

### Person Marks

- **Shape:** A 20px square with a 2px corner and a 1px inner pad. A 3 by 3 mosaic, mirrored left to right, drawn in one hue per person.
- **Colour:** Derived from the name, never in the gold range (30 to 125 degrees). Light marks at 50% lightness; dark marks at 74%.
- **Pairing:** Always beside the name. The reader's own name carries a small outlined "you" tag.

### Rail and Work Rows

- **Groups:** Four groups by who the work waits on: Waits for you, In motion, Conversations, Settled. Waits for you is headed in gold; Settled is collapsed by default. Counts sit in small square tags.
- **Row:** A lapis row with a 3px corner. Hover takes a 7% white wash. The open row takes Raised Lapis and an inset 1px ring; its title goes bold.
- **Proposal:** A row with an inset lapis seam and a gold action.

### Band

- **Shape:** Full width, 12px by 24px padding, 4.5rem minimum height.
- **Content:** The product mark (a 1rem gold square), then the bottom line, then the people and the Activity toggle. In the waiting tone the whole band becomes gold with Gold Ink text; in the calm tone it stays lapis with a quiet mark; in the lost tone it becomes hatched rose.

### Transcript Messages

- **Reader's own:** Azure Wash fill, aligned right, 38rem maximum, 4px corner.
- **Other people:** Paper fill with a hairline edge, aligned left.
- **Agent:** No fill; a 10px azure square marks the name.
- **System and events:** Dashed hairline, no fill, 15px text.
- **Tool runs:** A paper card with a hairline edge; status is a 8px square (azure running, moss completed, rose failed as a cross). Output is mono.

### Prompt Bar

- **Field:** Ground fill, Field Blue Stroke edge, 3px corner, 3.5rem minimum, 12rem maximum, vertical resize.
- **Send:** The primary button, aligned to the field's bottom edge.

### Activity Panel

- **Shape:** Paper panel with a hairline edge. A sticky header; tasks sit in ground cards with a 3px corner and small square flag tags. Blocked tasks read in rose.

### Landing and Join

- **Page band:** Lapis, 3.5rem minimum.
- **Session list:** Hairline rules, no cards. Each session is a 1.125rem link.
- **Forms:** A 2.75rem paper field with a Field Blue Stroke edge. The join page's submit is gold on a lapis section; this is a divergence recorded in the report, not a model for future surfaces.

## Do's and Don'ts

### Do:

- **Do** set gold only on a waiting item, the band in its waiting tone, the waiting count and the proposal action (The Waits-Only Gold Rule).
- **Do** give every status a glyph shape inside its square tile and a word, so no status relies on colour (status is never colour alone).
- **Do** keep every size, gap and padding a multiple of 0.25rem (The Module Rule).
- **Do** let a healthy state take no space: no sentence in the band, no empty rail group.
- **Do** derive a teammate's mark hue from their name and keep it out of the gold range.
- **Do** use ink on gold and never a light colour on gold.

### Don't:

- **Don't** put gold on a control that starts or creates work when nothing waits for a person.
- **Don't** add a resting drop shadow to a card, row, button or panel.
- **Don't** make a status or a person a circle or a pill; keep the square tile.
- **Don't** set text in gold except the Gold Word of a waiting status.
- **Don't** change the rail or band to grey in either scheme.
- **Don't** load external fonts, images, icon fonts or network assets; the system stack is the only type.
- **Don't** add a new colour outside the palette for a single surface; a new state takes an existing tone.
