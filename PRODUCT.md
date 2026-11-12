# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Engineers and maintainers of a GitHub repository, working together in one shared session with a proactive agent. They open the page to find out what needs their decision (a worker's question, a failed run, a finished pull request, an issue the agent proposes to take), answer it, and leave. Several teammates can be in the same session at once. (Inferred from README.md, AGENTS.md and the approved redesign brief; no live interview was possible.)

## Product Purpose

pi-superagent is a durable agent that follows a repository's issues, runs workers in sandboxes, and opens pull requests. The web UI is the place a person talks to the agent and watches the work. Success is attention saved: the person sees at once what waits for them, and nothing else asks for their eyes.

## Positioning

The agent acts only when asked or when a written rule allows it, and speaks only when a person must act or can use a result. A UI that leads with "what waits for you" and lets a healthy state take no space is the product's own philosophy, drawn.

## Operating Context

A session page with a list of conversations (the main chat, work items for issues and pull requests, subagents, forks), a transcript with tool calls, a prompt bar, and an Activity panel for the durable task graph. A landing page lists sessions and starts one; a join page asks a display name. Teammates are visible through presence and by who wrote each message.

## Capabilities and Constraints

- Work item statuses: queued, running, needs-human, failed, done, proposed, closed.
- User transcript text arrives as "[Name]\nbody".
- No external fonts, images or network requests; no new dependencies; no server or protocol change.
- Light and dark by prefers-color-scheme; WCAG AA; status never by colour alone; reduced motion and forced colours honoured.
- Dev-only /fixture route renders every state with fixed data.

## Brand Commitments

Name: pi-superagent. Binding visual direction from the owner's brief: gold belongs only to things that wait for a person, a calm blue carries everything else.

## Evidence on Hand

README.md, PHILOSOPHY.md, AGENTS.md, src/client/fixture.ts. No logo, screenshots or user research exist.

## Product Principles

1. Take as little human attention as possible, give as much value as possible.
2. What waits for a person comes first; a healthy state takes no space.
3. The main conversation routes and relays; work items do the work.
4. Prefer a default to a setting, an attribute of an existing concept to a new concept.

## Accessibility & Inclusion

WCAG AA contrast, visible focus on every control, status never by colour alone, reduced motion, forced colours, usable on phones.
