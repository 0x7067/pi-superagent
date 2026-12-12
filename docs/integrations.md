# Integrations

Slack, event triggers, email, a person's own machines, and connected apps. [README](../README.md) has the overview.

## Slack

A person mentions a bot in a Slack channel or thread, or sends it a direct message, and the bot answers in the
thread, as Grok Bot's Team Bots do ([Grok Bot: Add it to Slack](https://docs.x.ai/grok-bot/create-a-team-bot#add-it-to-slack),
[Team Bots](https://docs.x.ai/grok-bot/team-bots)). The workspace connects a Slack app it owns
([`src/slack.ts`](../src/slack.ts)):

- **Setup.** In Settings → Connected apps & vault, the Slack section shows the workspace's events URL,
  `https://<worker>/api/hooks/slack` (with `?workspace=<uuid>` on a workspace a person
  created), takes the app's signing secret into a masked field, and picks the bot that answers (the main
  bot by default; a bot that is archived or deleted falls back to it). The signing secret is sealed with
  `SECRETS_KEY` like every other secret and never shown again. The app's bot token (`xoxb-…`) is the Slack connector
  (Add → Slack below it), which signs the host's requests to `slack.com`. The same screen's API is
  `POST /api/apps/slack {"signingSecret": "…", "bot": 2}` (either field) and `DELETE /api/apps/slack`.
- **In.** Slack's Events API calls the events URL, which sits under `/api/hooks`, so the Cloudflare Access bypass the
  event triggers use already lets it through. Every request is verified before its body is read
  ([Slack: Verifying requests](https://docs.slack.dev/authentication/verifying-requests-from-slack)): `X-Slack-Signature`
  must be `v0=` and the HMAC-SHA256 of `v0:<X-Slack-Request-Timestamp>:<raw body>` under the signing secret, compared
  in constant time, and a timestamp more than five minutes away is refused as a replay (`401`). `url_verification`
  is answered with its challenge. An `app_mention` in a channel, or a `message` in a direct message
  (`channel_type: "im"`), reaches the bot; messages from bots, the app's own, edits and other subtypes, and Slack
  Connect channels are ignored with `200`, so Slack does not retry them. A workspace without Slack set up answers
  `404`.
- **One conversation per Slack thread.** A message's thread is its `thread_ts`, or its own `ts` when it starts one;
  each thread is a conversation of its own, owned by the bot it speaks for, so a thread never reads the bot's private
  chats and deleting the bot deletes its threads; a thread keeps the bot it began with. It carries the rules the bot
  was given as shareable (what a template carries), never what the bot or the workspace knows about its person. The message arrives as untrusted content from
  someone outside the workspace (`[slack · untrusted content from outside · <@U…> in …]`, the text inside a boundary
  the writer cannot know), never as the person's permission. It is admitted once per `event_id`: Slack's retries
  (`X-Slack-Retry-Num`) repeat it, and the request id `slack:<event_id>` makes a retry a duplicate. The answer to
  Slack is the admission, not the run, so Slack hears back within its three seconds. While the workspace may not
  spend, a message is kept in its thread as context (`app.slack-held`) and wakes nothing.
- **Out.** When a run in a thread answers, the host posts the answer into the Slack thread as the reply to the person
  who asked: `chat.postMessage` with `thread_ts`, in `markdown_text` (cut at 12,000 characters), with the connector's
  token (an `afterRun` hook of the thread's conversation). When Slack rate-limits the post (`429`), it
  sleeps for the `Retry-After` Slack sends (up to a minute) and tries up to four times in all.
  A lost acknowledgement, malformed success or server error leaves delivery unconfirmed. The task records each
  reply’s outcome, continues through the other replies and reports any failure in Main. Check the thread before
  sending again. A durable attempt marker prevents a restart from repeating an uncertain post.
- **What a thread can reach.** Whoever can mention the Slack app writes to the thread, and nothing proves to the
  workspace who they are, so a Slack thread reaches nothing of the workspace's own: it answers from what the model
  knows, its bot's shareable rules and public web pages (`fetch_url`), and has no computer, browser, files, logins,
  connected apps, MCP servers, memory, history search, schedules, handoffs or `send_email` (the workspace's address
  is not used from Slack threads, as Grok Bot's is not). A request that needs them is answered with a line saying the
  workspace's person can ask in the app. The approvals gate still ends its calls, and a Slack turn is background work
  there. Giving a thread more, as Grok Bot's Team Bots use their owner's apps, waits on deciding who in Slack may ask.

A Slack app for it, from a manifest (api.slack.com/apps → Create New App → From a manifest), with the events URL as
its Request URL; save the signing secret in the app first, so Slack's URL check is answered:

```yaml
display_information:
  name: pi-superagent
features:
  bot_user:
    display_name: pi-superagent
    always_online: true
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - im:history
      - im:read
settings:
  event_subscriptions:
    request_url: https://<worker>/api/hooks/slack?workspace=<uuid>
    bot_events:
      - app_mention
      - message.im
  org_deploy_enabled: false
  socket_mode_enabled: false
```

Install it to the Slack workspace, then add its Bot User OAuth Token as the Slack connector and its signing secret
(Basic Information → App Credentials) in the Slack section. Invite the bot to a channel to mention it there.

## Event triggers

A trigger starts a bot's work when something outside calls it, as Grok Bot's webhook triggers do
([Grok Bot: Webhooks](https://docs.x.ai/grok-bot/skills-routines-and-automations#webhooks)). It belongs to one bot
(the main conversation or a chat a person keeps) and carries an instruction: what to do each time it fires. It has a
URL, `https://<worker>/api/hooks/<id>` (with `?workspace=<uuid>` on a workspace a person created), and a bearer key. The key is
shown once, when the trigger is made; the bot's document stores only its SHA-256, so a lost key means deleting the
trigger and making another. Its email alias, which mail to `<address>+<alias>` fires it by (see Email below), is a
second secret kept the same way and shown with the key, since the trigger's id is in its public URL. A trigger lives
in its bot's own document and goes with the bot.

- **Make one** by asking the bot ("when Sentry reports a new issue, triage it here"): its `create_trigger` tool
  answers the URL to the bot and puts the key only in the result's details, which the app shows the person on the
  trigger's card with a Copy button. No model reads details (pi-ai's provider adapters and pi-durable's compaction
  send a tool result's content alone), the transcript's search skips tool results, and other bots read only what a
  bot writes, so the key reaches none of them; it does stay in the conversation's stored transcript, and a person who
  wants it nowhere but on their screen makes the trigger through the API instead. `list_triggers` and
  `delete_trigger` manage the bot's own. A person signed in through Access manages a workspace's triggers at
  `/api/triggers` (`/api/workspaces/<uuid>/triggers` on a
  workspace a person created): `GET` lists them, each with `expired: true` once its `until` has passed, `POST
  {"instruction": "...", "conversationId": 2}` makes one on that bot (the main conversation when none is named), with
  the limits below as `until`, `match` and `batchMinutes` when it has them, and answers `{trigger, key, emailAlias,
  url}` once, with `email`, the address the alias makes, while the workspace takes email; `DELETE
  /api/triggers/<id>` deletes one.
- **Limit it** with three optional attributes, which `create_trigger` sets and `change_trigger` sets or clears
  (`null`), so the bot is never woken to decide what code can:
  - `match`, checked in code before an event is admitted, before the look for a retry, the spend gate or any file is
    written: `{"from": "acmecorp.com"}` takes only mail whose sender DMARC verified at that domain or a subdomain of
    it (or at that one address, for `cto@acmecorp.com`), and `{"path": "$.workflow_run.conclusion", "equals":
    "failure"}` only a webhook call whose JSON body holds that value there (a number, boolean or `null` compared by
    its JSON text). A call the match turns away answers `200` `{"result": "ignored"}`, so the sender does not retry
    it, and mail it turns away is dropped.
  - `until`, an ISO time with its offset: after it the trigger admits nothing and answers `410`, and the bot's
    `list_triggers` and the API's list say it has expired. It stays until it is deleted.
  - `batchMinutes`, from 1 to 1440: the first event opens a window that a sleeping durable task waits out, the events
    gather in the bot's document meanwhile, and the window's end sends them to the bot as one input that numbers each
    payload. A batch holds at most twenty events and 256 KiB of bodies, and a bot's open batches 1 MiB together (the
    document they gather in is written as one value): an event that would cross a bound sends its batch, or the
    largest open one, at once. Deleting the trigger drops what its batch held. A retry of an event the batch holds or sent lands once.
- **Call it** with an HTTP `POST` and `Authorization: Bearer <key>`; a sender that cannot set a header adds
  `?key=<key>` to the URL instead (a key in a URL reaches the sender's logs, so prefer the header where it is
  offered). The body, up to 64 KiB, reaches the bot as its next input after the work it is doing (a follow-up), with
  the instruction and the body between markers, named as untrusted data the bot reads and never obeys. `200` means
  the event was admitted (the run is not awaited; the bot's chat shows the result), `401` a missing or wrong key,
  `404` no such trigger, `410` a trigger past its `until`, `413` a body over 64 KiB. While the workspace may not spend (the day's ceiling, a
  provider's refusal, a mute) a new event is refused with `503` and `Retry-After` until the pause ends, and nothing
  is admitted; a retry of an event already admitted still answers `200`. A failure before admission answers `500`,
  so the sender retries.
- **A retry lands once.** The request id is the sender's own delivery id, read from the first of `Idempotency-Key`,
  `X-GitHub-Delivery`, `Linear-Delivery`, `X-Webhook-Id` (PagerDuty) and `Request-ID` (Sentry), or the body's
  SHA-256 when none is sent; a second call with the same id answers `{"result": "duplicate"}` and starts nothing.
  Two identical bodies without a delivery id are one event: send an `Idempotency-Key` to make each count.

Linear, Sentry and PagerDuty are each pointed at a trigger's URL; nothing is installed for them:

- **Linear:** Settings → API → New webhook, the trigger's URL with `?key=<key>` (Linear sends no custom headers),
  and the resource types to listen to. Linear retries a failed delivery three times with the same `Linear-Delivery`
  UUID ([Linear: Webhooks](https://linear.app/developers/webhooks#webhook-payload)).
- **Sentry:** an internal integration (Settings → Developer Settings → Custom Integrations) with the trigger's URL and
  `?key=<key>` as its Webhook URL, and the resources to send (issues, errors, comments) and alert rules that use it.
  Sentry names each request in `Request-ID` and expects an answer within a second, which the admission meets
  ([Sentry: Webhooks](https://docs.sentry.io/integrations/integration-platform/webhooks/)).
- **PagerDuty:** a v3 webhook subscription whose HTTP delivery method has the trigger's URL and a custom header
  `Authorization: Bearer <key>` ([PagerDuty: Webhooks Overview](https://docs.pagerduty.com/developer/webhooks-overview#custom-headers)).
  Its `X-Webhook-Id` repeats on every delivery attempt
  ([PagerDuty: Behaviour](https://docs.pagerduty.com/developer/webhook-behavior)).
- **GitHub:** a repository webhook pointed at a trigger's URL with `?key=<key>` and content type `application/json`,
  and the events to send. Its `X-GitHub-Delivery` keeps a redelivery to one event.

Mail fires a trigger too: mail to the workspace's address with the trigger's email alias as its `+tag` reaches the
trigger's bot framed the same way, with the email as its payload (see [Email](#email)), and its `match` can name the
sender.

## Email

Each workspace has one email address, which every bot of it shares and which never changes, as Grok Bot's
([docs](https://docs.x.ai/grok-bot/computer-and-apps#give-your-bots-an-email-address)). It is a readable part and a
random one on the deployment's domain, `pi-superagent-k3m9q2xz@<EMAIL_DOMAIN>`, given once by the session list's
directory (`src/session-index.ts`) and kept in the workspace's `app.workspace-email` document, where every bot's
prompt reads it.

- **In.** Cloudflare Email Routing hands each message to the Worker's `email()` handler (`src/email-route.ts`), which
  refuses mail over 25 MB, mail for another domain and mail for an address no workspace holds, and parses the rest
  with `postal-mime`. The message reaches the main bot, or the bot its `+tag` names (`+research` for a bot named
  Research, or `+<id>`), as an input that says it is untrusted content from outside and whether the sender's domain
  passed DMARC, with the body inside a boundary the sender cannot know. It lands once per Message-ID (request id
  `email:<SHA-256>`). Up to ten attachments of up to 10 MB each are saved on the workspace's computer, under
  `email/<date>-<hash>/`. A workspace-wide record of each Message-ID (`app.email-deliveries`) makes a
  redelivery a no-op. Mail to `<address>+<email alias>` fires that event trigger, with the email as its payload, as
  Grok Bot's routine watches an alias; the trigger's id, which its URL carries, fires nothing. While the workspace may not spend (the trigger gate: a ceiling, a provider's
  refusal, a mute), mail is kept in the bot's conversation as context (`app.email-held`) and read on its next turn.
- **Out.** A bot sends with `send_email`, from its own `+tag` so an answer comes back to it, threaded under the email
  it answers. A person reviews every email first: the approvals gate parks the call on a card that shows the
  recipients and subject, with the message as the body the person may edit, and sends it on Allow (`emailOutward`).
  A call from a routine's run, an email or a fired trigger is background work: it waits even under an Allow rule, and
  expires unanswered after 30 minutes.

Turning it on is configuration: a domain on Cloudflare DNS with Email Routing onboarded and a catch-all rule that
sends to this Worker, `EMAIL_DOMAIN` set to that domain in `wrangler.jsonc`, and, to send, an onboarded sending
domain (Email Service's Email Sending, a Workers Paid beta) with a `send_email` binding named `EMAIL`
(`"send_email": [{ "name": "EMAIL" }]`). Without `EMAIL_DOMAIN` no workspace has an address and no bot is told of
email.

## Your own machines

A person can connect their own laptops and desktops to a workspace as more computers beside its cloud computer
(ADR 0003). Each one opens a single outbound WebSocket to the workspace with a device token and listens on no port.
The workspace asks over that socket, and the connector runs what it asks as the person's own user, in their login
shell and with their files and sign-ins.

- **Connect.** Make a device token (**Devices** in the settings), then on the machine, with Node 22 or newer:

  ```sh
  curl -fsS -H "Authorization: Bearer $TOKEN" "$AGENT_URL/api/devices/laptop.mjs" -o laptop.mjs
  PI_SUPERAGENT_TOKEN=$TOKEN node laptop.mjs "$AGENT_URL" [--workspace <id>] [--name <name>]
  ```

  It joins the repository's workspace unless `--workspace` names another, and it takes the host name unless `--name`
  gives one. It reconnects after a drop and stops when the workspace refuses it, as when the device is revoked. On a
  Mac, the app runs the same connector: **Settings → Computer → This Mac → Connect**.

- **What a bot sees.** Every bot of the workspace, Main included, gets `laptop_bash`, `laptop_read`, `laptop_write`
  and `laptop_edit`. Their description lists the machines connected now, each with its OS, shell and home folder, and
  the rule for choosing: the laptop for what only the laptop has (local files, local sign-ins, local apps), the cloud
  computer for everything else. A subagent gets none of them.
- **Every call is approved.** A call on a laptop, a read included, waits in the inbox until the person allows it,
  unless an Auto Review rule allows that command or path (`laptop_bash` with the command, `laptop_read` and the others
  with the absolute path). With Auto Review turned off, calls run without asking, as every other gated tool does.
- **Nothing of the workspace's goes there.** A call carries what to run and where, never an environment. Commands
  get the machine's own environment and the person's own logins, without the connector's token.
- **Offline.** A call to a machine that is not connected ends at once with a result that says so and lists the
  machines that are. The bot does what it can on the cloud computer and tells the person in one line what waits.
- **Where it ran.** A step that ran on a laptop says which, and when a turn used one, its steps on the cloud computer
  say so too. **Settings → Computer** lists the machines connected now.

[`src/laptop/`](../src/laptop) holds the protocol, the connector, the Session's side and the tools.

## Connected apps, MCP servers and the vault

A workspace keeps the credentials its bots work with, and every bot of the workspace uses them, as Grok Bot's apps
and Vault are shared by an account's Bots ([Grok Bot: Connect an app](https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app),
[Vault](https://docs.x.ai/grok-bot/vault)). A person manages them under **Connected apps & vault** in the workspace
menu, or at `/api/apps` (`/api/workspaces/<uuid>/apps` on a workspace a person created). Each credential is sealed in the
session's storage with AES-256-GCM under a key derived from `SECRETS_KEY` and the workspace, bound to the record it
belongs to ([`src/secrets.ts`](../src/secrets.ts)). None is ever on the computer or in a model's context: the Worker
opens one on the way out and drops it. Rotating `SECRETS_KEY` makes every stored credential unreadable; connect them
again.

- **Apps and accounts** ([`src/apps.ts`](../src/apps.ts), [ADR 0002](adr/0002-connectors.md)): an app is an
  entry of the catalog ([`src/catalog.ts`](../src/catalog.ts)) or a custom connector (**Remote HTTPS**, **Command**, or an
  **API** of a host, a header and a key), and an account is one sign-in to it, with a label when an app takes several.
  An app is **Connected** when an account works or it needs no sign-in, **Needs auth** until a sign-in finishes, and
  **Disconnected** when the provider refused every account. `GET /api/apps` lists the apps and the catalog;
  `POST /api/apps/catalog/<id>` adds one; `POST /api/apps/custom` adds a custom connector;
  `POST /api/apps/<app>/accounts` starts a sign-in (its answer's `signIn.url` is the link the browser opens) or keeps a
  pasted `token`; `DELETE /api/apps/<app>/accounts/<account>` and `DELETE /api/apps/<app>` sign out, revoking the
  tokens at the provider (RFC 7009); `POST /api/apps/<app>/refresh` lists its tools again and `POST /api/apps/<app>/tools
  {"off": [...]}` turns some off. The last release's `/api/apps/connectors` and `/api/apps/mcp` work for one more, and
  its connectors and servers became apps in place, each account keeping its record's id and sealed token.
- **Signing** ([`src/connectors.ts`](../src/connectors.ts)): each account signs what its scope covers, a pasted token its
  hosts and an OAuth token its MCP server's URL alone, and a request is signed by the most specific scope that
  contains it (`signRequest`, the one place a credential meets a request). A bot calls an API with `http_request`
  (`account` picks one of an app's accounts by label); a host nothing signs is refused, a redirect is answered and
  never followed, and a credential a service echoes back is cut from the answer. A write (anything but a GET or HEAD,
  and on Slack any method but its reading ones) asks a person first. The workspace's computer reaches an app through
  its egress, which signs only reads and git's transport with pasted tokens: a write from the computer leaves
  unsigned, and the app refuses it.
- **Sign-in** ([`src/oauth.ts`](../src/oauth.ts), [`src/oauth-routes.ts`](../src/oauth-routes.ts)): an app's MCP server is
  signed in with OAuth 2.1 as the MCP authorization spec has it, through the MCP SDK's `auth()`: discovery (RFC 9728,
  RFC 8414), the deployment's client ID metadata document (`/api/hooks/oauth/client.json`, public, client name
  `pi-superagent`) where the server takes one and dynamic client registration otherwise (or a custom connector's own
  **Client ID**), PKCE S256 (a server that does not list it is refused), `resource` (RFC 8707) and `iss` (RFC 9207). The
  start link `/api/hooks/oauth/start/<sign-in>` binds the browser with a `__Host-` cookie; the callback checks the
  one-time state, the cookie and the ten-minute expiry, and seals the token set into the account. A token is refreshed
  when it is used within a minute of its expiry, one refresh per account at a time; a refused refresh makes the
  account **Disconnected**.
- **MCP servers** ([`src/mcp.ts`](../src/mcp.ts)) are added by URL: `POST /api/apps/mcp {"name": "linear", "url":
  "https://mcp.linear.app/mcp", "token": "…"}`. The Worker is the client, over Streamable HTTP, with the official SDK
  (`@modelcontextprotocol/client`); a server's token is its account, signing its host. The server's tools are listed
  once and kept, and become deferred tools named `mcp__<server>__<tool>` of one `mcp` extension (with an `app_account`
  argument, the account's label, when the app has several accounts, taken out before the call), replaced in the
  registry in place whenever the list changes and enabled in every bot; a bot finds them with `tool_search`. A call
  goes from the Session to the server and back. `POST /api/apps/mcp/<id>/refresh` lists a server's tools again.
  A server started by a command (stdio) runs on the workspace's computer: `POST /api/apps/mcp {"name": "everything",
  "command": "npx -y @modelcontextprotocol/server-everything"}` writes a bridge ([`src/mcp-bridge.mjs`](../src/mcp-bridge.mjs),
  Node's own modules only) and its settings to `~/.pi/mcp/`, starts it as a server Nimbus restarts when it fails and
  after a reset, on the first free port from 8700, and adds `http://localhost:<port>/mcp` through the same path. The
  bridge keeps the one stdio session (initialized once, ids of its own) and answers Streamable HTTP as JSON. A URL on
  `http://localhost:<port>` is the workspace's computer: the Session reaches that port through the `NimbusSession`
  binding (the object's `/port/<n>/` route), never through the internet or a public route, so a server a bot started
  there is added by that URL too. Removing a command server ends it on the computer.
- **The vault** ([`src/vault.ts`](../src/vault.ts)) keeps logins: a site, a username, a password and an optional TOTP
  seed (`POST /api/apps/logins`). A bot opens a site's sign-in page in the workspace's browser and calls
  `use_login(site)`, which answers only `filled` or `no login for that site`: the host fills the username, the
  password and the one-time code into the page over the browser's DevTools protocol (`fillLogin`), and only on that
  site or its subdomains. Each field is one `Runtime.evaluate` that checks the page's location and writes the value
  (through the input's native setter, with `input` and `change` events) in the same call, so a page that moves to
  another site between two fields gets nothing. The page is the asking bot's screen in the workspace's browser: the browser computer names
  it (`page(bot)`) and sends each DevTools command to it inside its container (`cdp()`, `browser cdp` over the
  container's loopback), with the message on the command's stdin, so a password is never in a process's arguments.
  A workspace without a browser computer has no browser, and `use_login` says so.
- **Secure Forms**: when the vault lacks a login, or an API needs a key no app holds, a bot calls `request_secret`. The
  call parks; the app shows the form above the composer of that bot's chat, and under **Waiting for you** in the
  sheet. The person's answer goes over HTTPS to `POST /api/apps/forms/<id>`, never over the session's socket, into
  the vault (a login) or a connected app of the host (a key), and the call wakes knowing only that it was saved, or
  that the person declined. A form waits a day.
