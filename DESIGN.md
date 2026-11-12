---
name: pi-superagent
description: A library due-date slip for agent work, where only what is due carries ink.
colors:
  cloth: "oklch(0.31 0.05 165)"
  cloth-deep: "oklch(0.26 0.045 165)"
  cloth-ink: "oklch(0.96 0.015 150)"
  cloth-ink-2: "oklch(0.84 0.035 155)"
  cloth-rule: "oklch(0.43 0.05 165)"
  stamp: "oklch(0.42 0.19 300)"
  overdue: "oklch(0.5 0.19 28)"
  overdue-deep: "oklch(0.38 0.15 28)"
  overdue-wash: "oklch(0.955 0.025 28)"
  go: "oklch(0.45 0.11 155)"
  canary: "oklch(0.93 0.11 100)"
  canary-ink: "oklch(0.27 0.05 95)"
  paper: "oklch(0.975 0.006 150)"
  paper-2: "oklch(0.945 0.012 150)"
  leaf: "oklch(0.995 0.003 150)"
  selected: "oklch(0.925 0.035 160)"
  ink: "oklch(0.23 0.025 190)"
  ink-2: "oklch(0.44 0.02 180)"
  rule: "oklch(0.87 0.012 160)"
  rule-strong: "oklch(0.7 0.02 165)"
typography:
  display:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "clamp(2rem, 3.4vw, 2.875rem)"
    fontWeight: 800
    lineHeight: 1.05
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.012em"
  title:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 600
  meta:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.3
  stamp:
    fontFamily: "Libre Franklin Variable, Franklin Gothic Medium, Helvetica Neue, arial, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "0.06em"
  mono:
    fontFamily: "Courier Prime, Courier New, courier, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.45
  mono-strong:
    fontFamily: "Courier Prime, Courier New, courier, monospace"
    fontSize: "0.875rem"
    fontWeight: 700
rounded:
  corner: "3px"
spacing:
  rail-inset: "0.75rem"
  rail-gutter: "1rem"
  page-gutter: "1.5rem"
  entry-gap: "1.125rem"
components:
  button:
    backgroundColor: "{colors.leaf}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.corner}"
    padding: "0.35rem 0.8rem"
    height: "2.25rem"
  button-disabled:
    backgroundColor: "{colors.paper-2}"
    textColor: "{colors.ink-2}"
  button-submit:
    backgroundColor: "{colors.cloth}"
    textColor: "{colors.cloth-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.corner}"
    padding: "0.35rem 0.8rem"
    height: "2.5rem"
  button-submit-hover:
    backgroundColor: "{colors.cloth-deep}"
    textColor: "{colors.cloth-ink}"
  button-submit-disabled:
    backgroundColor: "transparent"
    textColor: "{colors.cloth}"
  button-rail:
    backgroundColor: "transparent"
    textColor: "{colors.cloth-ink}"
    rounded: "{rounded.corner}"
    padding: "0.2rem 0.6rem"
    height: "1.875rem"
  button-card:
    backgroundColor: "{colors.canary-ink}"
    textColor: "{colors.canary}"
    rounded: "{rounded.corner}"
    padding: "0.15rem 0.7rem"
    height: "1.75rem"
  text-button:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    typography: "{typography.meta}"
    padding: "0.125rem 0.25rem"
  text-button-hover:
    textColor: "{colors.ink}"
  input:
    backgroundColor: "{colors.leaf}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.corner}"
    padding: "0.55rem 0.7rem"
  input-disabled:
    backgroundColor: "{colors.paper-2}"
  stamp-needs-you:
    backgroundColor: "transparent"
    textColor: "{colors.stamp}"
    typography: "{typography.stamp}"
    rounded: "{rounded.corner}"
    padding: "0.1rem 0.4rem"
  stamp-failed:
    backgroundColor: "transparent"
    textColor: "{colors.overdue}"
    typography: "{typography.stamp}"
    rounded: "{rounded.corner}"
    padding: "0.1rem 0.4rem"
  state-plain:
    textColor: "{colors.ink-2}"
    typography: "{typography.meta}"
  state-running:
    textColor: "{colors.go}"
    typography: "{typography.meta}"
  slip:
    backgroundColor: "{colors.leaf}"
    textColor: "{colors.ink}"
    rounded: "{rounded.corner}"
  slip-row:
    backgroundColor: "{colors.leaf}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    padding: "0.55rem 0.625rem 0.55rem 0.75rem"
  slip-row-hover:
    backgroundColor: "{colors.paper}"
  slip-row-selected:
    backgroundColor: "{colors.selected}"
  proposal-card:
    backgroundColor: "{colors.canary}"
    textColor: "{colors.canary-ink}"
    rounded: "{rounded.corner}"
    padding: "0.6rem 0.75rem"
  message-user:
    backgroundColor: "{colors.paper-2}"
    textColor: "{colors.ink}"
    rounded: "{rounded.corner}"
    padding: "0.5rem 0.875rem 0.625rem"
  code-block:
    backgroundColor: "{colors.paper-2}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.corner}"
    padding: "0.55rem 0.7rem"
  notice-error:
    backgroundColor: "{colors.overdue-wash}"
    textColor: "{colors.overdue-deep}"
    rounded: "{rounded.corner}"
    padding: "0.7rem 0.875rem"
  count-badge:
    backgroundColor: "{colors.cloth}"
    textColor: "{colors.cloth-ink}"
    rounded: "{rounded.corner}"
    padding: "0.05rem 0.35rem 0"
---

# Design System: pi-superagent

## Overview

**Creative North Star: "The Due-Date Slip"**

The workspace is the slip pasted inside a library book: ruled rows, one fixed cell at the right edge, and ink only on
what is due. A bottle-green buckram rail holds the slip and the proposal cards; the work is read on cool paper beside
it. A row that waits for a person is stamped in violet, a row that failed is stamped in vermilion, and every other row
is plain text that recedes.

The system is dense and quiet. Type is small and tight, surfaces are flat, corners are barely eased, and separation
comes from hairline rules and two paper tones. Colour is information: violet, vermilion, running green and canary each
mean one thing, and a healthy state takes no space at all. The connection status disappears when connected, the
activity count disappears at zero, and the Fork action stays out of sight until a pointer or the keyboard reaches its
message.

Motion follows the same economy. A "Needs you" stamp lands once with a 180ms press, a running mark blinks in two
steps, and a button drops one pixel when pressed. State changes are instant; the stylesheet declares no transition.

**Key Characteristics:**

- A cloth rail and a paper ground, with ink reserved for what waits for a person or failed.
- State as a mark in one fixed cell, at the same position on every row.
- Two voices: a gothic sans for everything read, a typewriter face for everything catalogued.
- Flat surfaces, hairline rules, one 3px corner.
- Motion in steps: one stamp press, one two-step blink.

## Colors

A green-tinted paper palette with four inks, each bound to one meaning.

### Primary

- **Buckram Green** (`cloth`): the rail and the landing cover, the Send button, links, the focus ring on paper, the
  text caret and the activity count badge. It is the colour of the product's own surfaces and actions.
- **Buckram Shadow** (`cloth-deep`): the hover state of a cloth-filled button.
- **Cloth Lettering** (`cloth-ink`): text and headings on cloth, and the label of cloth-filled controls.
- **Faded Lettering** (`cloth-ink-2`): secondary text on cloth: the session line, the cover's subtitle, a disabled
  rail button.
- **Cloth Seam** (`cloth-rule`): borders of controls that sit on cloth, and the rail's scrollbar.

### Secondary

- **Date-Stamp Violet** (`stamp`): the "Needs you" stamp, and nothing else.

### Tertiary

- **Overdue Vermilion** (`overdue`): the "Failed" stamp, a blocked task's reason, form alerts, the label of a
  diagnostic and the border of the transcript's error notice.
- **Overdue Deep** (`overdue-deep`): running text that reports a failure, on paper or on the wash.
- **Overdue Wash** (`overdue-wash`): the ground of an error notice.
- **Running Green** (`go`): the "Running" state text, its square mark and the responding cursor.
- **Canary Card** (`canary`): the stock of a proposal card. It also serves as the text selection colour everywhere and
  as the focus ring on cloth, where the cloth-green ring would vanish.
- **Card Ink** (`canary-ink`): text on canary, and the fill of a card's Start button.

### Neutral

- **Slip Paper** (`paper`): the page ground, and the hover tone of a row on a leaf.
- **Shelf Paper** (`paper-2`): the second paper tone: a person's own message, code blocks, disabled fields and
  buttons.
- **Leaf White** (`leaf`): the lightest surface: the slip, the session list, the activity panel, fields and default
  buttons.
- **Selected Wash** (`selected`): the current conversation's row and the open Activity toggle.
- **Catalogue Ink** (`ink`): primary text.
- **Pencil Grey** (`ink-2`): secondary text, plain states, timestamps, placeholders, text buttons.
- **Hairline** (`rule`): dividers between rows, panel edges, the header and prompt-bar rules.
- **Ruled Line** (`rule-strong`): borders of fields and default buttons, the hanging line of tool calls and nested
  tasks, the dashed frame of a queued message, scrollbars.

### Named Rules

**The One Violet Rule.** Violet means "Needs you". It appears on that stamp and on no other element, so a violet mark
anywhere on the screen is a request for the person.

**The Ink Is Due Rule.** Only "Needs you" and "Failed" are framed stamps. Running, queued, done, closed, waiting and
completed are plain text; running adds green and a square mark, the rest stay in Pencil Grey.

**The Vermilion Is Failure Rule.** Vermilion and its wash report something that went wrong. A warning, a highlight or
a destructive button takes another treatment.

## Typography

**Display Font:** Libre Franklin Variable (with Franklin Gothic Medium, Helvetica Neue, arial, sans-serif)
**Body Font:** Libre Franklin Variable (same stack)
**Label/Mono Font:** Courier Prime (with Courier New, courier, monospace)

**Character:** Libre Franklin is the gothic of library signage and rubber stamps, set small and heavy for names and
light for reading. Courier Prime is the typed catalogue card: it marks anything a machine issued.

### Hierarchy

- **Display** (800, clamp(2rem, 3.4vw, 2.875rem), line-height 1.05, tracking -0.035em): the product name on the
  landing cover. The rail's product name is the same weight at 1.0625rem, tracking -0.02em.
- **Headline** (700, 1.25rem, line-height 1.25, tracking -0.012em, balanced wrap): the conversation title; 1.0625rem
  on a phone.
- **Title** (700, 1.125rem, tracking -0.01em): section headings on the landing page; the Activity heading uses 1rem.
- **Body** (400, 0.9375rem, line-height 1.5): transcript text, at a 68ch line inside a 46rem column. Notices from the
  system, schedules and compaction drop to 0.875rem in Pencil Grey.
- **Label** (600, 0.8125rem): buttons and field labels. The same size at 700 names things: rail headings, the author
  of a message, a proposal's title, the current row; at 500 it is a resting row on the slip.
- **Meta** (500, 0.75rem, line-height 1.3): plain states, text buttons, the typing line.
- **Stamp** (700, 0.6875rem, tracking 0.06em, uppercase): the two framed stamps.
- **Mono** (400, 0.8125rem, line-height 1.45): tool output, arguments and code; 0.75rem with tabular figures for times
  and counts.
- **Mono Strong** (700, 0.875rem): tool and task names. An issue number inside a sans title is set in mono 700 at
  1.06em.

### Named Rules

**The Two Voices Rule.** Franklin carries everything a person reads; Courier carries everything the system issued:
issue numbers, tool and task names, times, counts, the runtime line, arguments and output.

**The Stamp Case Rule.** Uppercase and positive tracking belong to the two stamps. Headings, buttons and labels are
sentence case at normal or negative tracking.

## Layout

The session workspace is a full-height grid that never scrolls as a page: an 18rem cloth rail and one flexible column.
Each region scrolls on its own. The conversation column stacks a header, the transcript and the prompt bar; the
transcript's content is held to 46rem with paragraphs at 68ch, and the prompt bar repeats that width as a 40.5rem
field plus a 5rem Send button.

The rail reads top to bottom as name, slip, proposals. The slip is a leaf panel inset 0.75rem from the rail's edges;
each row is a two-column grid whose right column is a fixed 5.5rem stamp cell, separated by a hairline that runs the
full height of the row. Proposal cards sit below, 0.5rem apart, and take at most 45% of the rail.

Activity opens on demand. From 75rem it is a third column (18rem to 23rem) with a hairline on its left edge; below
75rem it replaces the conversation column. Below 44rem the rail lies across the top: the slip rows become leaf chips
of at most 15rem and the proposal cards become 16.5rem cards, each in a sideways scroller with hidden scrollbars, and
every gutter becomes 1rem. Fields set 1rem type on a phone.

The landing page uses the same two materials: a cloth cover column (18rem to 26rem) with 3rem by 2.5rem padding, and a
paper column of at most 44rem with 3rem gutters. On a phone the cover stacks above the content.

Spacing is tight and varied by role: 1rem gutters in the rail, 1.5rem in the conversation, 1.125rem between transcript
entries, 0.5rem between a message and its tool calls, 0.55rem above and below a slip row.

**The Fixed Cell Rule.** A state sits in the same cell on every row: the right column of the slip, straight after the
tool name in a tool call, first in the links line under a title. A reader scans one column to find what is due.

**The Healthy Is Empty Rule.** A healthy or empty state renders nothing visible. It stays in the accessibility tree
when it carries meaning, as the connected status does.

## Elevation & Depth

The system is flat. The stylesheet contains no box-shadow, gradient or backdrop effect. Depth is tonal and comes from
three papers on one cloth: Leaf White panels on the cloth rail, Slip Paper as the ground, Shelf Paper for a person's
own message and for code. Edges are 1px hairlines.

The single moment of depth is the stamp press: a "Needs you" stamp arrives from 1.45 scale, an 8 degree tilt, zero
opacity and a 2px blur, and settles at a 2 degree tilt in 180ms on `cubic-bezier(0.16, 1, 0.3, 1)`. It runs once, and
only when the person has not asked for reduced motion.

### Named Rules

**The Flat Paper Rule.** Surfaces separate by paper tone and hairline. A panel that needs to stand out moves one paper
tone or gains a 1px rule.

**The Step Rule.** Change is a step: states swap instantly, the running mark blinks in two steps every 1.2s, a pressed
button drops 1px. Both animations sit behind `prefers-reduced-motion: no-preference`.

## Shapes

One corner, 3px, on every framed thing: buttons, fields, cards, the slip, stamps, notices, code blocks, the count
badge and the focus ring. Running marks and the responding cursor are square-cornered blocks. Panels that span a
region (the rail, headers, the activity column) have no radius.

Borders are 1px. The stamps alone take 1.5px, drawn in the stamp's own colour, and "Needs you" is tilted 2 degrees
anticlockwise; "Failed" sits level. A queued message is the one dashed frame. Tool calls and nested tasks hang from a
single 1px Ruled Line on their left edge, indented 0.875rem.

Focus is a 2px solid ring, offset 2px: Buckram Green on paper, Canary on cloth. Fields pull the ring to the border and
turn the border green; a row that is a link draws the ring 2px inside its own edge.

## Components

### Buttons

Plain, compact and square-shouldered; the label does the work.

- **Shape:** 3px corner, 1px border, at least 2.25rem tall, 0.35rem by 0.8rem padding, Label type.
- **Default:** Leaf White with a Ruled Line border and Catalogue Ink text. Hover darkens the border to ink; pressing
  drops the button 1px. Disabled is Shelf Paper with a Hairline border and Pencil Grey text.
- **Submit:** Buckram Green fill with Cloth Lettering; hover is Buckram Shadow. Send is 2.5rem tall and 5rem wide.
  While it waits for a message it keeps its cloth border and text on a transparent ground.
- **On cloth:** transparent with a Cloth Seam border and Cloth Lettering, 1.875rem tall; hover brightens the border.
- **On canary:** Card Ink fill with Canary text, 1.75rem tall.
- **Text button:** an underlined Pencil Grey label at Meta size with no frame, for Fork and for loading earlier
  messages. Hover turns it to ink. Fork is invisible until its message is hovered or the button is focused, on
  devices that hover.
- **Toggle:** the Activity button, when open, takes a cloth border and the Selected Wash. Its count is a cloth badge
  in mono, hidden at zero.

### Stamps and states

The signature. A stamp is an outline in its own ink with a transparent ground: 1.5px border, 3px corner, 0.1rem by
0.4rem padding, Stamp type.

- **Needs you:** Date-Stamp Violet, tilted 2 degrees, lands with the press.
- **Failed:** Overdue Vermilion, level. Used for a failed work item and a failed tool call.
- **Running:** plain Running Green text at 600 with a 0.4rem square mark that blinks in two steps. The same mark shows
  while the session connects.
- **Queued, done, closed, waiting, completed:** plain Pencil Grey text at Meta size.
- **Task flags:** plain Pencil Grey text, separated by a middle dot.

### The slip

- **Container:** a Leaf White panel with a 3px corner on the cloth rail, scrolling inside itself.
- **Row:** title on the left at 0.8125rem, a fixed 5.5rem state cell on the right, a full-height hairline between
  them and a hairline between rows. The whole row is the link.
- **States:** hover is Slip Paper; the current conversation is the Selected Wash with a 700 title.
- **Phone:** rows become separate leaf chips in a sideways scroller; a chip with no state drops the cell.

### Proposal cards

- **Style:** Canary stock, 3px corner, 0.6rem by 0.75rem padding, Card Ink text. A 700 title with its issue number in
  mono, a short description, and a Start button at the bottom right.

### Inputs / Fields

- **Style:** Leaf White, 1px Ruled Line border, 3px corner, 0.55rem by 0.7rem padding. Placeholder in Pencil Grey.
  The message box is a fixed 4.5rem tall and does not resize.
- **Focus:** the border turns Buckram Green under a 2px ring with no offset.
- **Disabled:** Shelf Paper with a Hairline border.

### Transcript

- **Messages:** an author name at 700 with a mono timestamp, then body text directly on the paper. A person's own
  message sits on Shelf Paper with a 3px corner and bleeds 0.875rem into the gutter so its text stays aligned. A
  queued message swaps the fill for a dashed Ruled Line frame.
- **Tool calls:** hang from one Ruled Line under their turn. Each shows the tool name in mono 700, its state in the
  same position, a timestamp, then collapsible arguments and output in mono on Shelf Paper, capped at 22rem tall.
- **Runtime line:** one line of mono in Pencil Grey under the title, values in ink with tabular figures.

### Notices

- **Error in the transcript:** Overdue Wash with a 1px vermilion border and Overdue Deep text at 600.
- **Error in the rail:** Overdue Wash with Overdue Deep text and no border.
- **Form alert:** vermilion text at 600 under the form.

### Navigation

- **Links:** Buckram Green with a 1px underline set 0.18em below the text; hover thickens it to 2px. Links inside
  rows drop the underline and take the row's hover. The current link in the activity tree is 700 with a 2px underline.
- **Session list:** a bordered leaf panel of hairline-ruled rows, name at 600 on the left, a mono detail on the right;
  the whole row is the link.

## Do's and Don'ts

### Do:

- **Do** frame a state only when a person must act or something failed: "Needs you" in violet, "Failed" in vermilion,
  each a 1.5px outline in its own colour on a transparent ground.
- **Do** write every other state as plain text in Pencil Grey, and give "Running" its green and its square mark.
- **Do** put a state in the same cell on every row of a list.
- **Do** set issue numbers, tool and task names, times, counts and output in Courier Prime, and everything else in
  Libre Franklin.
- **Do** separate surfaces with a paper tone or a 1px hairline, and use the 3px corner on anything framed.
- **Do** let a healthy or empty state take no visible space, and keep it in the accessibility tree.
- **Do** switch the focus ring and the selection to Canary on cloth.
- **Do** put every animation behind `prefers-reduced-motion: no-preference`.

### Don't:

- **Don't** use violet for anything other than "Needs you".
- **Don't** fill a stamp, and don't frame a healthy state as a pill or badge.
- **Don't** add a box-shadow or a gradient; no surface in this system has one.
- **Don't** add transitions or eased drifts; a state change is a step.
- **Don't** set headings, buttons or labels in uppercase or with positive tracking; that is the stamp's voice.
- **Don't** use vermilion for emphasis that is not a failure.
- **Don't** introduce a second radius or a pill shape on a framed element.
