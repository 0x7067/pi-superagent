# Architecture refactor progress

Baseline: `8801b42e` (`main`). The goal is to remove parallel implementations without changing the product, persisted data, or public contracts. The current design stays in [Architecture](architecture.md), [App](app.md), and the [ADRs](adr/0001-bots.md); this is a record of the refactor, not another specification.

## Ownership map at the baseline

| Area                     | Owner and dependency direction                                                                                                                                                                                                                                          | What to preserve                                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| UI and design            | Exact screens own their feature state and actions; `app/app.contract` composes routes and genuinely shared state; `app/app.forma` owns visual roles. The TS entry wires feature sources to a workspace session.                                                         | One contract for web, macOS and iOS. The fixture is a test substitute, not a second production backend.                              |
| Public API and auth      | `src/index.ts` dispatches; `src/auth.ts` verifies credentials; the workspace directory checks personal ownership; workspace and feature routes translate HTTP into Session calls. `src/protocol.ts` owns the socket wire contract.                                      | Existing URLs and status/reply shapes, the difference between credentials and ownership, and the route-specific Origin requirements. |
| Domain and state         | One Session Durable Object per workspace. Feature modules own schedules, approvals, connectors, pages and bot behavior. pi-durable owns conversations, transcript ranges, task execution and document commits; Session binds alarms, sockets and feature ports.         | Document and task kind names and versions, checkpoint formats, request identity, replay behavior and eviction recovery.              |
| Data and caching         | SessionIndex and its directory feature modules own workspace/device/template indexes. A session owns its own durable documents and page snapshots; the App holds disposable snapshot and transcript projections. The sandbox Worker owns browser and sandbox lifetimes. | Directory and workspace state must not move across Durable Object boundaries implicitly or make an App cache authoritative.          |
| Config and deployment    | Wrangler config names host bindings; `.dev.vars.example` and generated types describe env inputs; workspace settings live in their session. App and sandbox build tooling stay separate.                                                                                | Existing env names, pinned package versions, distinct sandbox deploy lifecycle, and rollback constraints.                            |
| Errors, retries and logs | Durable owns execution retry and recovery; feature owners decide what a refusal or retry means. `src/worker-log.ts` structures Worker events using Durable's error formatter. The App reports client failures rather than pretending the Worker can observe them.       | Don't merge different retry policies or rely on log text as an API.                                                                  |
| Boundaries and proof     | Import and size checks enforce layer direction and screen ownership. Graph tools inventory imports, document/task names and host state. Vitest runs Worker integration, and Exact browser tests run against the fixture.                                                | Coverage must follow both static imports and the platform boundaries tests actually cross.                                           |

Baseline checks: the dependency graph tracked 402 files and 2,086 edges, with no cycle even when type edges are included. The App ownership inventory found 306 declarations and no cross-file writes. The Worker inventory found 45 document declarations, nine task declarations, 28 recognized storage writes and 17 SQLite tables; its invariant check passed. These tools cannot see every runtime binding or computed import.

## Decisions and completed rounds

### 1. Interpret incoming HTTP headers in one place

Selected: share the facts, not the authorization policy. `src/http-request.ts` distinguishes missing, same, and foreign Origin (including an opaque `null`) and recognizes WebSocket upgrades. Access admission, device revocation, workspace routes, and the Session/laptop handshakes now use it. Deleting the duplicate checks does not move authentication or authorization across boundaries. Moving every policy into one gate would hide legitimate differences and risk changing which clients get a 401, 403, or 426.

Proof: tested the repository-versus-personal browser policy and missing-Origin device revocation against unchanged production code first. Then the same four suites passed against the refactor (69 tests on each side); lint and Worker/client/fixture TypeScript checks passed. Independent review traced each credential and route policy and found no behavior change. The later Voxl handoff regression and isolated live check are recorded below. No URL, credential rule, response, or constant changed.

### 2. Give work recovery one alarm owner

Selected: add a recovery operation to the existing Cloudflare `SessionAlarm`, rather than keep letting 14 callers synthesize an active Durable wake or wrap the calls that admit work. Feature modules no longer handle `Wake`; Session supplies the current Durable wake and the alarm adapter retains its earliest-deadline and erasure behavior. pi-durable 1.6.0 delegates the alarm to the host and documents that `onWake` comes after the commit. Actual wake notifications, activation order, and the post-commit schedule controls are unchanged. No timers or constants changed.

Proof: 269 local tests passed before and after across the alarm, recovery, eviction, chat, schedule, triggers, voice, browser, email, Slack and approvals suites. Added assertions for a pending recovery heartbeat, earlier durable sleep, and deferring the idle deletion retry. Independent review also exercised workspace erasure and checked all 14 call sites. The later isolated real-model and sandbox run is recorded below.

### 3. Apply the App mount rule to local resources

Selected: let source-boundary lint resolve against all tracked and unignored checkout paths, the same candidate ordering the dependency graph uses, then use only modules for reachability and cycles. Previously a raw asset under `src/client/` could use a direct path out of the App because the mount check saw only modules. The runtime boundary, Exact mount mapping, generated input handling and immutable-revision graph stay separate.

Proof: the Node fixture test failed against the old linter on the missing diagnostic for `empty.svg?raw`. It now rejects the unmounted form, admits the mounted form, and confirms the graph records the actual resource. Existing boundary and App selector tests and `pnpm lint` passed. Independently reviewed. No product code or constant changed.

### 4. Make related-test selection follow real Worker bindings

Selected: a test-only binding import declares the Worker entry dependency to Vitest. Migrated the six affected suites instead of making every source change select the whole suite. Tests that already reach the entry through `cloudflare:test` or a source import need no extra edge; the sandbox stand-ins do not represent the sandbox Worker's real module graph.

Proof: pinned Vitest now selects 20 suites for `src/session.ts` (up from 15) and 22 for `src/session-index.ts` (up from 18). The new regression tests failed on the baseline, cover both edges, and still rule out an unrelated unit suite. The 124 tests in the six affected suites passed, as did all 68 Node script tests and lint and types. Independently reviewed. No CI workflow, product code, or constant changed.

### 5. Use the wire conversation summary at the App fixture boundary

Selected: type feature roster rows and the assembled roster with `ConversationSummary` from the existing wire protocol instead of creating a fixture row shape. `sayInRow` no longer casts a snapshot to find a row. Snapshot contributions cannot replace the roster, including a value of explicit `undefined`; the assembled roster is written last into its existing key slot so the other hooks and field order stay unchanged. Full fixture event typing remains out of scope: a trial surfaced 20 unrelated diagnostics, some of which would change fixture behavior.

Proof: fixture TypeScript, lint, the two Said browser cases and the All sheet roster case passed. The actual WebSocket fixture sent byte-identical initial frames for six representative scenarios (including fork and many-bot rosters). A focused Bun probe confirmed hook/key order and rejected two overwrite attempts. Independent review found the overwrite gap in the first version and approved the revised implementation. The Before (`8801b42e`) and After (`75dc408c`, isolated implementation tip) All sheet screenshots were byte-identical. No production protocol, UI, feature, or constant changed.

### 6. Carry verified actors as data in workspace HTTP routes

Selected: pass display attribution and execution identity from the authorized workspace dispatcher to the two HTTP routes that need them. Voice username overrides affect display only. The distinct `Guest`, `admin token`, and `the admin token` fallbacks remain, and a signed Access credential without email still has no execution identity. Chat and laptop sockets still synthesize the trusted envelope and recheck device admission. The browser screen proxy discards those Session-only headers rather than forwarding them to the viewer.

Proof: 128 focused tests and three new credential cases passed against unchanged Worker code. After the refactor 303 related tests passed; independent review also ran 233 tests against the combined header and actor changes. Tests cover spoofed attribution, missing email, both workspace types, proxy header stripping, and the socket device recheck. The later Voxl handoff regression and isolated live check are recorded below. No public route, permission decision, constant, or persistence format changed.

### 7. Give roster-sheet route membership one predicate

Selected: test the normalized route against `all`, `settings`, and `bots` in one place. Whole-stack lookup still drives link and Back handling. Widening still checks only the top entry and still requires an All entry. Activity remains an independent layer and is not closed just because the window widens. Route names and stack mutations are unchanged.

Proof: focused Chromium cases cover Back from All/Settings, widening onto the selected bot, the wide sidebar destinations, and widening with Activity open. The new Activity regression passed against unchanged application code first. The Before (`8801b42e`) and isolated After (`d986cb98`) screenshots show the same selected bot and sidebar, byte-for-byte. This proves handling of the viewport resize input, not a native device's rotation signal; no platform integration changed.

### 8. Give explicit App conversation opening one transition

Selected: share the state update, dispatch, wire send, and acknowledgement used by both explicit conversation-open sources. A routed open still validates the link and the loaded roster first; user selection still does not apply link validation. Initial snapshot selection and reconnect/replay are separate and unchanged.

Proof: four focused Chromium cases cover choosing a bot on the same socket, a live Activity link, invalid-link fallback, and a legacy alias. Independent review verified order, errors and separation from initial replay. The Before (`d1d2b161`) and isolated After (`a039a70f`) screenshots use the same viewport, scenario and bot selection and are byte-identical. No route, message, or constant changed.

### 9. Exercise the authenticated screen WebSocket handoff

Selected: keep the real Worker routes, browser gateway, Workerd response and socket pair, and substitute only the
container-port peer and its binding lookup. The peer replies with a binary message only after the client's text command,
so admission alone cannot pass. Assert the loopback URL and query, upgrade headers, and stripping of Session identity
and caller credentials at the browser boundary. No runtime code or constant changed.

Proof: 77 app-routes, browser and device tests passed; an independent reviewer reran the full app-routes file (22 tests).
The separate local check below reaches the real browser image and verifies the Voxl protocol itself.

### 10. Fail closed when the sandbox release cannot be read

Selected: distinguish confirmed absence from a failed read inside Wrangler 4.159.0, where the resolved account, API
base, credentials, HTTP status and primary API code are still available. The private status mode reads version tags
and every container page through the same connection settings. Status and upload use the generated config and Worker
name; an explicit empty `--env` prevents a second environment suffix from dotenv, and a conflicting Workers Builds
name override stops the run. Ordinary Wrangler status output and the separate image registry pin workflow are unchanged.
A direct API client would duplicate Wrangler's account, compliance host and login rules; scraping stderr would lose the
primary error distinction. Retire the pinned patch when Wrangler exposes a suitable structured interface.

Proof: the old script treated a reset connection, invalid JSON and an empty object as permission to upload. Offline tests
run the actual pinned CLI against a loopback fixture, with image pin and upload intercepted. All 102 Node script tests
passed. A known missing Worker or empty list can bootstrap; a matching tag and a container found on the second page
skip upload. Invalid HTTP status, credentials, JSON, version metadata, pagination, and target overrides stop before
pinning or upload. Independent review also checked ordinary CLI output and used real Wrangler dry runs without API
traffic. No live Cloudflare deploy ran.

## Isolated real-model and browser verification

Ran local Workerd with the companion sandbox Worker, a new personal workspace with no repository, a real model, and
Docker. The local verification checkout omitted only the remote Workers AI binding and used the configured model provider;
that local change is not in the branch. No staging or production Worker was deployed or used.

- The main model wrote and read back `ready` on the workspace computer. A fresh background Nimbus subagent ran five
  Code Mode commands with exit code 0: Node `v22.23.4`, `isomorphic-git` `2.44.0`, Python `42`, a file read-back of `hi`,
  and a local Git commit. The main agent replied before the child result and woke again to report it.
- The same local Worker served the real Voxl `v0.4.0` viewer from the repository's browser image. Requests received
  `401` without auth, `200` with auth, and `403` for a foreign Origin upgrade. A same-Origin authenticated socket returned
  `101`, delivered the Linux `1280×800` hello, and sent an H.264 Annex B payload after the client requested video. This
  proves the local Worker, sandbox Durable Object and real container handoff, not the hosted Cloudflare edge or Access.

## Architecture verification

The post-refactor graph still has no static cycles, including type dependencies. The App reports no cross-file writes. The Worker inventory has the same declared documents, tasks, recognized storage writes, and SQLite tables as the baseline. No Worker configuration, workflow, data migration, or deployment changed. The release tool adds a patch to the already-pinned Wrangler dependency. Tests now record the binding dependencies explicitly. The real-sandbox check below complements the Worker tests rather than replacing the stand-ins.

## Improvement backlog

| Status           | Candidate                                                                                                       | Why / next evidence                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Investigate      | Other App interaction facts                                                                                     | Keep navigation mutations separate until their stack-depth and deep-link contracts are understood. The Library action already owns shared copy and reset behavior; the remaining repetition is mainly its view.        |
| Verified locally | Real sandbox Worker integration                                                                                 | The real-model Nimbus and Voxl checks above pass. Hosted Cloudflare routing, Access, and deployed reverse egress RPC were not exercised.                                                                               |
| Investigate      | Potential overlap in route response shapes and configuration defaults                                           | Separate persisted defaults from display fallbacks and route-specific validation. No shared implementation is justified without tracing each real caller and compatibility rule.                                       |
| Kept separate    | Direct conversation lookup and snapshot roster admission                                                        | All 24 membership cases agree. In 6 cases the roster must read metadata while direct lookup can short-circuit. Keep the existing shared structural/marker predicates rather than add an async wrapper or change reads. |
| Pending approval | Removing old bookmarks, pre-ID device tokens, historical cleanup or task/document readers                       | They're documented compatibility paths. Do not remove them without usage/retention evidence and an explicit migration decision.                                                                                        |
| Pending approval | Changing Durable Object classes or deployment boundaries, replacing Exact, or changing prompts/product behavior | These are architecture or product decisions, not safe cleanup. No migration or prompt change in this refactor.                                                                                                         |
