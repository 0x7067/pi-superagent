# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A small engineering team that serves one GitHub repository with the agent. A person opens the chat for a minute to
ask for work, answer the agent's one question, or look at what a worker did.

## Product Purpose

pi-superagent is an agent that works on a team's repository: it takes requests from GitHub issue comments and from
its chat, runs a worker per work item in a sandbox, opens a draft pull request, proves the change and tells the
person once. The web UI is where a person sees what waits for them, then acts on it or talks. Success is the least
human attention spent for the most value received.

## Positioning

The agent acts only when asked or when a written rule allows it, and speaks only when a person must act or can use a
result. The main conversation routes, relays and looks at the work; workers change the repository. People merge.

## Operating Context

- The landing page at `/` starts a session and lists existing ones.
- The session workspace at `/sessions/<id>` holds a sidebar of conversations and proposed issues, a transcript with
  tool calls, a message box and an activity panel of running tasks.
- Work items live on GitHub as issues and pull requests; the chat links to both.
- Several people can be in one session at once and see each other typing.

## Capabilities and Constraints

- Terms that stay: session, conversation, work item, worker, subagent, proposal, activity, fork.
- A work item has one status: queued, running, done, needs you, failed, closed or proposed.
- React 19, Vite, plain CSS, no component library. Fonts are the only dependency a design may add.
- Every state of the workspace renders at `/fixture` in development.

## Brand Commitments

The name pi-superagent. No brand colour, typeface or logo exists.

## Evidence on Hand

No customers, metrics, quotes or logos exist; future work invents none.

## Product Principles

- Take as little human attention as possible, and give as much value as possible.
- The UI shows first what waits for a person.
- A healthy state takes no space.
- Prefer a default to a setting, and an attribute of an existing concept to a new concept.

## Accessibility & Inclusion

Keep every existing id, aria attribute, role and keyboard path. Honour reduced motion.
