# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

## Users

Two uses, equally primary. The few people a team allows to direct pi-superagent work in the team's workspace, the one
the deployment's repository has. A person also makes workspaces of their own and runs their own bots there. Either
way they open the app between other work to see what waits for them, talk to a bot, and check running work.
Teammates occasionally join a shared session under a display name, read the conversation and send messages to it.

## Product Purpose

The app is the console of pi-superagent: a person's workspaces (what waits for a person, the main chat and the
chats a person keeps, an editorial conversation thread with work capsules, full-session search, background activity
and schedules), opened on the person's own bots, and device-token sign-in. It succeeds when a person sees what needs
them, acts on it, and leaves, and when they set bots up to work on their own (routines, triggers, a task taught on
the computer), so that less waits on them at all.

## Positioning

The interface is judged by the attention it costs ([PHILOSOPHY.md](PHILOSOPHY.md)). It lists first what waits for a
person, and a healthy state takes no space. Every claim a bot makes comes with its evidence (the command, its output,
the draft), so trusting it costs one glance. Low attention means calm clarity and tactile warmth, never clinical
austerity.

## Operating Context

- One [Exact](https://github.com/expo/exact) app in `app/`: `app.contract` holds the views, `app.forma` the visual
  tokens, and `app.ts` the data logic.
- The same contract builds for the web (served by the Worker behind Cloudflare Access), macOS and iOS.
- A session is shared: several people may be in it at once, each under a display name.
- Requests also arrive from schedules, from other bots and from event triggers; each lands in the bot's own chat.
- The coding agent's work items have left the core (ADR 0001), and the app's views of them with it. Their transcripts are removed when the workspace opens, subject to retained forks.

## Capabilities and Constraints

- A two-pane workspace on wide windows (`>= 900pt` and macOS), the sidebar (`/`) beside an open conversation
  (`/chat/:id`); a phone opens into the conversation, with `All` (`/all`) a sheet over it. Sign-in (device token), the display-name
  welcome and the sessions error are centered welcome cards before the workspace, and a deployment that serves no
  repository opens on `Your workspaces`, the person's list with `New workspace`.
- Secondary workflows — `Activity & schedules`, `Devices`, `Display name` and the rest of the settings — open as
  native modal sheets from the gear's `Settings` (`/settings`), rather than occupying top-level tabs.
- A conversation holds a sticky translucent header (with its bot's name and an `ⓘ` that open its details panel), a
  conditional status
  strip (a settings override in force), the editorial transcript with expandable Work Capsules and a full-screen image
  lightbox, and a `glassGroup` floating stack holding the active approval card above a single-row pill composer.
- Every function, text and `testId` of the contract is verified by the tests in `app/*.test.contract`.

## Brand Commitments

- Name: pi-superagent.
- Native controls keep their platform material. The web workspace separates its regions by fill rather than by lines, and lifts
  only what a person acts on.
- The shared visual roles are recorded in [DESIGN.md](DESIGN.md).
- Voice: short, plain statements; a failure is reported as a failure.

## Design Direction

The app's behaviour, screen by screen, is specified in [docs/app.md](docs/app.md). Read it before changing a
screen: design work keeps the behaviour it specifies unless the owner changes it.

## Evidence on Hand

- The contract, tokens and tests in `app/`, and the fixture backend `app/server/fixture.ts`.
- No logo, illustration or photography exists; future work adds none without the owner.

## Product Principles

1. Take as little human attention as possible, and give as much value as possible.
2. What waits for a person comes first; a healthy state takes no space.
3. Prefer a default to a setting, and an attribute of an existing concept to a new concept.
4. Report honestly: unfinished is marked unfinished, a failure is a failure.

## Accessibility & Inclusion

- Every text meets at least 4.5:1 contrast against its ground.
- Touch targets are 44 points on a phone.
- Motion respects reduced motion: a running ring holds still.
