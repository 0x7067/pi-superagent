# ADR 0002: Connectors as Grok Bot has them

Status: proposed on 2026-11-21, for the owner to accept. The catalog and account operations are now implemented in [workspace-apps.ts](../../src/workspace-apps.ts). See [Integrations](../integrations.md) for shipped behavior.

## Context

A workspace's **Connected apps & vault** sheet (`app/app.contract`, `/api/apps` in `src/workspace-apps.ts`) takes a
pasted token today: GitHub or Slack (a preset of hosts and a header), "Other API" (a host, a header and a key), an MCP
server by URL with an optional bearer token, or by a command that runs on the workspace's computer, and vault logins.
Each credential is a connector bound to the hosts it signs (`src/connectors.ts`), sealed with AES-256-GCM under a key
derived from `SECRETS_KEY` and the workspace (`src/secrets.ts`), and added to a request only as it leaves: the
Worker's own requests (`http_request`, an MCP server's calls) through `signRequest`, the computer's through the
sandbox Worker's egress, which asks the Session to sign each request (`src/sandbox/egress.ts`). That foundation
matches Grok Bot's promise ("OAuth tokens are held on Cursor's connector backend, and the Bot invokes tools without
receiving them").

Grok Bot's connectors are far richer
([computer-and-apps#connect-an-app](https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app)):

- **A catalog.** "Open **Connect apps** from the sidebar, or follow an in-chat **Connect** card … Browse or search for
  the app, then add it." A person never finds a token.
- **The provider's sign-in, not a pasted token.** "When Grok Bot asks you to **Authorize** or **Authenticate**, finish
  the provider login in your browser." "If sign-in doesn't finish, choose **Reconnect** on the app, or **Reopen** on the
  in-chat card … Finish the sign-in within about 10 minutes."
- **Statuses.** "**Added** means the app is installed, not that you are signed in … choose **Authenticate** … if it
  shows **Needs auth** or **Disconnected**." "Confirm the app appears under **Installed**."
- **A bot connects for you.** "You can also ask a Bot to do this for you, for example 'Add the Linear app.' The Bot
  searches the catalog, installs the app on your account, and shows a **Connect** card when the app needs you to sign in.
  The app's tools are ready from your next message. A Bot can also add an MCP server that isn't in the catalog, by URL or
  by a command that runs on its computer … Adding a server on a private network, or one that uses a private certificate
  authority, asks for your approval first." "When a Bot reaches a sign-in page for a site that has an app, it uses that
  app if it's connected, or offers the app's **Connect** card."
- **Several accounts per app, by label.** "Under **Accounts**, choose **Add Another Account**. Give the account a label,
  like work or personal … Tell the Bot which account to use by its label, for example 'Use my work Notion.'" Some apps
  connect one account at a time (Gmail).
- **Removing an app** "everything the app added goes with it and you are signed out".
- **A custom connector.** "Choose **Add a custom connector** … Enter a **Name**, then pick a **Type**: **Remote HTTPS**
  takes a **Server URL**, with optional **HTTP headers** and an OAuth **Client ID** (a **Client Secret** field appears
  once you enter one); **Command** takes a **Command** and its **Arguments**. Choose **Add plugin** to save it."
- **Accounts of another person ask first.** "A teammate's Team Bot asks before it uses your accounts"; "In your own
  chat, it can also use your apps, but asks first with an **Allow** card"
  ([team-bots#whose-apps-it-uses](https://docs.x.ai/grok-bot/team-bots#whose-apps-it-uses)).
- **Policy.** An app the team's connector policy blocks "shows **Disabled by team admin**"
  ([teams-and-enterprises#connector-policy](https://docs.x.ai/grok-bot/teams-and-enterprises#connector-policy)).
- **Provider admin consent.** A company Google Workspace may say "**Your admin needs to review Grok**"; a Microsoft 365
  tenant "**Your organization's Microsoft 365 admin needs to approve this app**" with an approval link for the IT admin.
- **1Password** fills logins in the bot's browser after the person approves each one in 1Password; the bot never sees
  them ([computer-and-apps#connect-1password](https://docs.x.ai/grok-bot/computer-and-apps#connect-1password)).

The owner wants the product as close to Grok Bot as possible: its flow and its words where it has a flow or a word.

## Decision

### Grok's connect flow and words, screen by screen

The **Connected apps & vault** sheet becomes **Connect apps**, opened from the sidebar and the workspace menu, and the
vault moves to **Settings → Vault**, as Grok Bot has them ([vault](https://docs.x.ai/grok-bot/vault)). Each of Grok
Bot's screens and states maps to one of ours:

| Grok Bot                                                                                                                                                                                                                          | Ours                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Connect apps** at the foot of the sidebar (`Cmd/Ctrl+Shift+M`); on the phone, avatar → **Connect apps**                                                                                                                         | **Connect apps** at the foot of the sidebar, with the same shortcut, and in the workspace menu; a sheet on the phone (`apps` route)                                                                                        |
| The catalog, titled **Plugins**: **Search plugins**, **Featured** with **View all**, rows of icon, name and one line with **Add** or **✓ Added**, a **Password Managers** shelf                                                   | The same: the catalog (`src/catalog.ts`) titled **Plugins**, **Search plugins**, **Featured** with **View all**, rows with **Add** or **✓ Added**, grouped by category                                                     |
| An app's page: **Add**, **Accounts**, **Disconnect**, **Remove**, **Share**; its tools enabled or disabled one by one                                                                                                             | The same buttons; **Add** installs it with no account yet; **Disconnect** signs an account out (revoking its token) and keeps the app; **Share** copies the app's link; a tool turned off is left out of every bot's tools |
| **Authorize** / **Authenticate** (Authorize on the phone)                                                                                                                                                                         | **Authenticate** on the desktop and web, **Authorize** on the phone, as Grok Bot words them; both start the same sign-in                                                                                                   |
| The provider's sign-in in the browser, about 10 minutes to finish                                                                                                                                                                 | The provider's page in the browser (a new tab on the web, `ASWebAuthenticationSession` in the native apps); a sign-in waits 10 minutes                                                                                     |
| **Installed**, the list behind the connected count next to the title                                                                                                                                                              | **Installed**: every added app, with its state                                                                                                                                                                             |
| **Added** ("means the app is installed, not that you are signed in")                                                                                                                                                              | **Added**: in **Installed**, whatever its sign-in                                                                                                                                                                          |
| **Connected**                                                                                                                                                                                                                     | **Connected**: an account whose token works, or an app that needs no sign-in and whose tools were listed                                                                                                                   |
| **Needs auth**                                                                                                                                                                                                                    | **Needs auth**: added, with no account signed in yet, or its sign-in did not finish                                                                                                                                        |
| **Disconnected**                                                                                                                                                                                                                  | **Disconnected**: the provider refused the token (revoked, expired for good, as Stripe's do), so the account must sign in again                                                                                            |
| **Reconnect** on the app, **Reopen** on the card                                                                                                                                                                                  | **Reconnect** on the app starts the sign-in again for that account; **Reopen** on the card opens the same sign-in page while it is still waiting                                                                           |
| **Accounts** → **Add Another Account**, a label (work, personal), **Authorize**                                                                                                                                                   | The same, on apps the catalog marks as several-account; the first account takes the label the person gives it, or none                                                                                                     |
| "Use my work Notion"                                                                                                                                                                                                              | A bot picks an account by its label (`app_account` on the app's tools)                                                                                                                                                     |
| In-chat **Connect** card: icon, name, one line, "30 tools"; **Connect**, **Reopen**, **Retry**, **Try again**, "Still signing in to", **Finish setting up**; on the phone **Connect on your computer** for providers that need it | `connect_app` parks the bot's call on a **Connect** card above the composer; the tools are ready in the same run                                                                                                           |
| "Add the Linear app"                                                                                                                                                                                                              | `add_app` searches the catalog, adds the app, and shows its **Connect** card when it needs a sign-in                                                                                                                       |
| **Add a custom connector**: **Name**, **Type** (**Remote HTTPS**: **Server URL**, **HTTP headers**, OAuth **Client ID**, then **Client Secret**; **Command**: **Command**, **Arguments**), **Add plugin**                         | The same form and words, at the bottom of **Connect apps**                                                                                                                                                                 |
| Removing an app signs you out                                                                                                                                                                                                     | **Remove** revokes each account's token at the provider, deletes the tokens, and takes the app's tools from every bot                                                                                                      |
| **Disabled by team admin**                                                                                                                                                                                                        | Not built: a workspace has one owner (`src/workspaces.ts`). A deployment can hide catalog apps it has no client for (phase 2)                                                                                              |
| Your admin needs to review Grok / Microsoft admin approval link                                                                                                                                                                   | The provider's own page, unchanged; our card shows the provider's error and, for Microsoft, the admin-consent link                                                                                                         |
| A teammate's bot asks before it uses your accounts                                                                                                                                                                                | An account belongs to the person who connected it; a run that answers someone else asks that person with an **Allow** card first                                                                                           |
| **Email** app (the bots' own address)                                                                                                                                                                                             | The workspace's address (`src/email.ts`) listed in **Connect apps** as Grok lists it                                                                                                                                       |
| **1Password**                                                                                                                                                                                                                     | Out of scope here; the vault and Secure Forms stay as they are                                                                                                                                                             |

The labels follow [the Grok Bot reference, screen by screen](../research/grok-bot-reference.md#7-connect-apps)
(section 7, Connect apps, and the Connect card in section 4); where this record and the reference differ, the reference
wins.

### An app is a catalog entry; an account is one sign-in to it

- **The catalog** is code (`src/catalog.ts`), reviewed like code and versioned with the Worker, not a service. An
  entry names the app (its name, picture, category, one line of what it does), how it connects, and whether it takes
  several accounts. An entry connects in one of two ways:
  - **`mcp`**: the provider's hosted MCP server (a URL), signed in with OAuth 2.1 as the MCP authorization spec has it.
    Most of the catalog is this: the provider writes and maintains the tools, and the sign-in needs no app registered by
    us when the server's authorization server lets a client register itself (below).
  - **`api`**: the provider's REST API, signed in with OAuth 2.0 + PKCE through an OAuth app the owner registers with
    the provider (phase 2). The account's token signs `http_request` and the computer's reads on the hosts the entry
    names, as today's GitHub and Slack connectors do, and git's transport for GitHub.
  - **Both**: an entry may name a server and API hosts (GitHub: its remote MCP server for tools, its API hosts for
    `http_request` and git), with one account behind both.
- **An installed app** is a record in the workspace (`app.apps`, session scope): the catalog id, or a custom connector's
  own definition (name, type, URL, headers, command and arguments, an OAuth client id and sealed secret), its accounts,
  its MCP tools as last listed, the tools the person turned off on its page, who added it and when. **Add** creates it
  with no account. An app that needs a sign-in is then **Needs auth**, and its tools are not offered; an app that needs
  none (a **Command** server, a **Remote HTTPS** server that answers without credentials or with the **HTTP headers** it
  was given) is **Connected** as soon as its tools are listed, with no account, as today's servers are.
- **A tool turned off** on the app's page stays off: every install of the app's tools (the callback, **Refresh**, a
  relisting after a sign-in, the start of the workspace) leaves the turned-off names out of the registry and every bot,
  and a tool the server lists for the first time is on. Removing the app forgets the choices.
- **An account** is one sign-in: an id, a label, the provider's name for who signed in (an email, a login, a workspace
  name, from the token's userinfo or the provider's "who am I" call, so a person sees whose account it is), who
  connected it, its status, and its credential sealed for that record (`account:<id>`). The credential is an OAuth token
  set (access token, refresh token, expiry, scope, token endpoint and client), or a pasted token for the apps and custom
  connectors that take one.
- **The status shown is derived**, never stored twice: an app is **Connected** when one of its accounts works, or when
  it needs no sign-in and its tools were listed (an app of that kind whose listing fails is not added, as today's
  `addMcpServer` refuses a server that does not answer); **Needs auth** when it needs a sign-in and none has finished;
  **Disconnected** when every account it had was refused. Each account has its own status on the app's page.

### The sign-in, end to end

The Session holds every step; nothing passes through the computer or the model.

1. **Start.** **Authenticate** (or the Connect card's button) calls `POST /api/apps/<app>/accounts` (with an
   account's id for **Reconnect**, and a label for **Add Another Account**), signed in as today. The Session discovers
   or reads the provider's endpoints, makes a PKCE verifier (S256) and a 256-bit `state`, and keeps a sign-in record
   (`app.sign-ins`): the app, the account, the verifier sealed, a hash of the state, who started it, the conversation
   and parked call of a Connect card, and an expiry 10 minutes out. It answers with a start link,
   `https://<host>/api/hooks/oauth/start/<sign-in>`.
2. **The browser.** The app opens the start link (a new tab on the web, `ASWebAuthenticationSession` in the macOS and
   iOS apps). The start route sets a `__Host-` cookie binding this browser to the sign-in, and redirects to the
   provider's authorization endpoint with `response_type=code`, the client id, the fixed redirect URI, the scopes, the
   `state`, the `code_challenge`, and, for an MCP server, `resource` (RFC 8707).
3. **Callback.** The provider redirects to the one redirect URI of the deployment,
   `https://<host>/api/hooks/oauth/callback`. The Worker reads which workspace from the `state` (the Session's id and a
   random part), and the Session checks the state's hash, the expiry, the browser's cookie, and the `iss` parameter when
   the provider sends one (RFC 9207, against mix-up), then spends the sign-in record so it works once. It exchanges the
   code with the verifier at the token endpoint, asks who signed in, seals the token set into the account and sets it
   **Connected**, lists an MCP server's tools, enables them in every bot (`syncMcp`) except those turned off, and wakes
   a Connect card's parked call. The page it answers says "Connected to Linear as ana@example.com; you can close this
   tab" and, in the native apps, ends the browser session through the app's URL scheme.
4. **Failure.** A provider's `error` (denied, admin approval needed) ends that sign-in record with the provider's words
   on the page and on the card; the account stays **Needs auth**, and **Reconnect**, **Retry** or **Try again** starts a
   new sign-in record for the same account and the same card. A failure does not wake a parked `connect_app` call: the
   call waits on, so a retry that succeeds wakes the run that asked.

**Why `/api/hooks`.** The redirect URI must be one fixed URL per deployment: providers match it exactly, and an app
registered with Google or Microsoft lists each one. `/api/hooks` is already a Cloudflare Access bypass (README,
"Cloudflare Access", step 3), and an Access path covers the paths under it ("If no separate, specific rule is set for
`dashboard.com/eng/exec`, it will inherit any rules set for `dashboard.com/eng`",
[Access application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)).
The callback must be outside Access: the native apps have no Access cookie, and the system browser that finishes the
sign-in may have none either. Its only credential is the one-time `state` with the browser's cookie, as a webhook's is
its signature. `oauth` becomes a reserved hook name beside `slack` (`SLACK_EVENTS_HOOK`), so no trigger can take it. No
new public path and no new Access application are needed.

### Tokens: sealed per workspace, refreshed on use, revoked on remove

- **Stored** in the workspace's own storage, sealed under the workspace's key and bound to the account's record, as
  every credential is today. An OAuth client's registration (its client id, and a secret when the server issues one) is
  kept per workspace and authorization server (`app.oauth-clients`), sealed the same way. Nothing reaches the computer,
  a model's context, a tool's result or a log.
- **Refreshed on use, in the Session.** Before a request is signed (`signatureFor`, which `http_request`, the MCP client
  and the computer's egress all reach), an access token within a minute of its expiry is refreshed with its refresh
  token. One refresh per account at a time: a Durable Object's input gate opens while it awaits a `fetch` ("awaiting
  async operations like `fetch()` … opens the input gate, allowing other requests to interleave", [rules of Durable
  Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)), so two calls
  could spend one rotating refresh token and the second would be refused. The Session keeps the in-flight refresh as a
  promise per account, which concurrent requests await; it reads the stored token set again inside it, commits the new
  set before it resolves, and a rotated refresh token replaces the old one in that commit. The MCP SDK does not do this
  for us (it has no single-flight refresh), so the Session refreshes before it hands the SDK a token.
  `blockConcurrencyWhile` is not used for it: it holds every event of the workspace and resets the object after 30
  seconds or on a throw ([Durable Object state](https://developers.cloudflare.com/durable-objects/api/state/)). The map
  is memory. An eviction between the provider's answer and the commit loses a rotated refresh token: the next request
  tries the spent one once, which works where the provider allows a retry (Linear keeps a lost refresh retryable for 30
  minutes; Microsoft does not revoke the old token), and otherwise the account is **Disconnected** and the person signs
  in again with **Reconnect**. The window is one token request long, and no design that keeps the token in the workspace
  closes it; the refresh is the first await after the read, and the commit the first after the answer, to keep it that
  short. A provider's `invalid_grant` sets the account **Disconnected**, and the bot reads "Linear needs you to sign in
  again" with the Connect card to do it; a 401 from the resource with a token that should be valid refreshes once and
  then does the same.
- **No background refresh.** A token is refreshed when a bot uses it, never by an alarm: an app nobody uses costs
  nothing, and a provider that ends connections after a fixed time (Stripe) shows **Disconnected** the next time it is
  needed, as Grok Bot does ("If you've used Stripe recently, a Bot tells you when it needs reconnecting").
- **Revoked on remove.** **Remove** (an account or the app) calls the provider's revocation endpoint (RFC 7009) when
  it has one, and deletes the sealed tokens and the account in one commit whether or not the provider answered.
  Removing one account of several drops its label from the `app_account` choices and leaves the tools to the others.
  Removing the last account of an app that needs a sign-in takes the app's tools out of the registry and every bot and
  leaves it added and **Needs auth**; removing the app removes its accounts and its tools.

### The in-chat Connect card

- **`connect_app(app, account?, reason)`** is a tool with `callers: ["model"]`, as `request_secret` and `approval_rules`
  are: it parks on a signal the way a Secure Form does (`src/vault.ts`), holding no invocation, and wakes when a sign-in
  for its app and account finishes, or the person writes instead (`dismissForms`'s rule: a new message closes the card
  and the run reads it). A failed sign-in leaves it waiting with **Retry** on the card, so the run that asked gets the
  tools from whichever attempt succeeds. It waits a day for a person's own request and 30 minutes for background work,
  as approval cards do.
- **The card** sits above the composer of the bot's chat and in **Waiting for you**, with Grok Bot's parts and words:
  the app's icon, name, one line and tool count ("30 tools"), the bot's reason, and **Connect**, which starts the sign-in
  above. While the sign-in is open it reads "Still signing in to Linear" with **Reopen**; after a failure, **Retry** (or
  **Try again** when the provider refused); once connected, **Added**; for an app that needs a step after sign-in,
  **Finish setting up**. On the phone, a provider that cannot finish there shows **Connect on your computer**. The
  person dismisses it by writing instead, as with a Secure Form. When the
  sign-in finishes, the call returns "Linear is connected as ana@example.com; its tools are ready from your next step",
  and the tools are enabled before the call returns, so the bot uses them in the same run. Grok Bot says "from your next
  message"; ours is sooner.
- **On a sign-in page.** The prompt's connected-apps section tells a bot that reaches a sign-in page of a site that
  has a catalog app to use the app if it is connected, or to call `connect_app` instead of signing in through the
  browser, as Grok Bot does.

### A bot adds an app or a server

- **`add_app(query)`** searches the catalog and adds the best match; it then calls into the same path as the card when
  the app needs a sign-in. Adding an app the catalog lists asks nothing: it reaches nothing until the person signs in.
- **`add_mcp_server(name, url | command, arguments?)`** adds a custom connector. A server by URL on the internet with
  OAuth goes to the Connect card; a server on a private network or `localhost` other than the workspace's computer is
  refused, as `mcpUrl` refuses it now; a command runs on the computer, which a bot can already do with `bash`, and its
  tools are every bot's. Each is an outward tool: the approvals gate shows the URL or command and asks first, as Grok Bot
  asks for a private network.
- **Removing** stays the person's: a bot asks with the approvals gate before `remove_app`, since removing signs out.

### Several accounts, by label

- An app the catalog marks `accounts: "many"` takes **Add Another Account** with a label; the others take one, and
  **Authenticate** on a connected one replaces it (Gmail's rule).
- **MCP tools take the account as an argument.** The app's tools are listed once and installed once; when the app has
  more than one account, each tool's schema gains an `app_account` parameter whose values are the labels, and the
  prompt names the default (the first account). The Session takes `app_account` out of the arguments before the call
  and signs it with that account's token, so the server never sees it. The name is ours, not the provider's: a tool
  that already has an `app_account` property is installed for its default account only, and the prompt says so.
  Doubling every tool per account would crowd `tool_search` for no gain.
- **`http_request` takes `account`**, a parameter of its own, the same way. A host is still signed by one app (today's
  rule), and an app's several accounts choose among themselves by that argument; the computer's egress signs reads with
  the default account.
- A Connect card or `add_app` for a second account carries its label, so "Connect my personal Notion" lands where the
  person means.

### MCP servers with OAuth

- **The client is the MCP TypeScript SDK the Worker already uses.** `@modelcontextprotocol/client` 2.4.0 (its
  `workerd` export already serves the Worker) has the `OAuthClientProvider` interface (`clientMetadata`,
  `clientInformation`/`saveClientInformation`, `tokens`/`saveTokens`, `saveCodeVerifier`/`codeVerifier`,
  `redirectToAuthorization`, `state`, `invalidateCredentials`, and `clientMetadataUrl` for a client ID metadata
  document) and `auth()`, which runs discovery, registration, the code exchange with S256 PKCE, `resource` and the
  `iss` check, and refresh
  ([client/auth.ts](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/client/src/client/auth.ts)).
  The Session implements the provider over its own documents and `SecretBox`; `redirectToAuthorization` records the URL
  as the sign-in's instead of navigating. The provider keeps the `issuer` the SDK stamps on client information and
  tokens, which the SDK checks.
- **Not the Agents SDK's MCP client.** `agents` 0.34.0's `MCPClientManager` now runs in a plain Durable Object, but
  only through `Lifecycle.install(this).use(mcp)`, which brings its own `fetch` handler, SQLite schema and callback
  route; its `DurableObjectOAuthClientProvider` keeps tokens unsealed in storage, and it revokes nothing at the provider
  ("only deletes local state",
  [authorization.ts](https://github.com/cloudflare/agents/blob/main/packages/agents/src/mcp/client/authorization.ts));
  its lifecycle is "still experimental"
  ([lifecycle.md](https://github.com/cloudflare/agents/blob/main/docs/agents/lifecycle.md)). The Session is a
  pi-durable `Harness` host; it takes the provider's storage layout as a model (client, tokens and discovery state per
  server, `state` as a nonce with the server's id, a 10-minute link) and none of its machinery.
  `@cloudflare/workers-oauth-provider` is the server side of OAuth, for exposing an MCP server, and has no part here.
- **Discovery, as the spec has it** (latest revision 2026-07-28,
  [authorization-server discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)).
  A server's 401 names its protected resource metadata (RFC 9728) in `WWW-Authenticate`, with the well-known paths as
  the fallback; that names the authorization server, whose metadata (RFC 8414, then OpenID discovery) names its
  endpoints and whether it takes client ID metadata documents or dynamic client registration. An `issuer` that differs
  from the one the client asked for is refused. PKCE S256 is required, and a server whose metadata lists no
  `code_challenge_methods_supported` is refused
  ([security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations)).
  A 403 `insufficient_scope` asks for the union of the scopes, which is a new sign-in: the call shows the Connect card.
- **Registration, with no app registered by the owner**, in the spec's order
  ([client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)):
  1. **A pre-registered client**: a custom connector's **Client ID** and **Client Secret** (Grok Bot's fields), or, in
     phase 2, a catalog entry's client the owner registered.
  2. **A client ID metadata document**, when the authorization server advertises
     `client_id_metadata_document_supported`: the client id is `https://<host>/api/hooks/oauth/client.json`, a JSON
     document the Worker serves (`client_id` equal to that URL, `client_name`, the redirect URI, the grant types), under
     the same Access bypass. One client for every workspace of a deployment, and nothing to store.
  3. **Dynamic client registration** (RFC 7591), which the spec keeps "for backwards compatibility" and most hosted
     servers still offer: the Session registers with `application_type: "web"` once per workspace and authorization
     server (keyed by its `issuer`, as the spec requires), and keeps the answer sealed. A workspace's registration never
     serves another.
  4. **A bearer token** in **HTTP headers**, as today, for a server with no OAuth.
- **Provider REST APIs are not MCP.** An `api` entry's provider publishes no protected resource metadata (GitHub
  answers 404 at `/.well-known/oauth-authorization-server`), so `auth()` does not fit it: the catalog holds its
  endpoints, and the Session runs the same code flow with `oauth4webapi`, which runs on Workers and does PKCE, refresh
  and revocation ([oauth4webapi](https://github.com/panva/oauth4webapi)). Both paths share the sign-in record, the
  routes, the sealed token set and the refresh rule.
- **Signing stays one path.** An MCP account's token signs requests to its server's origin and path through
  `signRequest`, not inside the SDK's transport: the transport gets the workspace's signing fetch as today, and the
  `OAuthClientProvider` is used for discovery, sign-in and refresh only. A host that serves several MCP servers
  (`mcp.atlassian.com`) is signed by path prefix, the server's URL, so two apps on one host never share a token.
- **One signer per request, the most specific.** Each signer has a scope: a whole host (a pasted or migrated token, an
  `api` entry's hosts) or a URL prefix (an OAuth-issued MCP token). A request is signed by the signer with the longest
  scope that contains its URL, so a server's own token wins under its path and a host-wide token signs the rest of the
  host. Two signers with the same scope are refused when the second is added, as `addConnector` refuses a second
  connector for a host today.
- **Tokens are bound to the server.** The `resource` parameter goes on every authorization and token request, and an
  access token is sent only to the resource it was issued for, as the spec requires.

### Migration of today's connectors

- `app.connectors` and `app.mcp-servers` move into `app.apps` with the documents' own `migrate` (pi-durable's
  `defineDoc`), in one version step, on each workspace's next start:
  - a `github` or `slack` connector becomes the catalog's GitHub or Slack app with one account whose credential is the
    pasted token (`auth: "token"`), status **Connected**;
  - an MCP server by URL becomes a custom connector of type **Remote HTTPS**; the `http` connector its `connectorId`
    names (the token given with it, `src/mcp.ts`) becomes that app's account, and no app of its own. That account
    keeps signing its whole host, as the connector did, so `http_request` to other paths on it works as before; only a
    token from an OAuth sign-in is bound to the server's path (its `resource`);
  - every other `http` connector becomes a custom connector of type **API** (host, header, prefix, key), the one type
    Grok Bot lacks: it is what `request_secret` makes for "an API needs a key no app holds", which the secure secret
    card does in Grok Bot;
  - an MCP server by command becomes a custom connector of type **Command**, its whole command line in **Command** and
    **Arguments** empty, since the bridge runs it as one shell line (`src/mcp-bridge.mjs`) and splitting it would lose
    pipelines and inline environment variables. A new one joins **Command** and its **Arguments**, each argument quoted
    for the shell, into that one line.
- **Each account keeps its record's id** (`con_…`), so the ciphertext, sealed for `connector:<id>`, still opens: the
  account's credential is read with the old additional data until it is next written, then sealed again for
  `account:<id>`.
- **The API keeps its old operations for one release** (`POST /api/apps/connectors`, `/api/apps/mcp`) beside the new
  ones (`/api/apps/<app>`, `/api/apps/<app>/accounts`), and the app moves to the new ones in the same pull request.
- A migrated pasted-token app keeps working. Its page offers **Authenticate** once the catalog entry signs in with
  OAuth, which replaces the token with a refreshable one.

### Security

- **Tokens never reach a bot or the computer.** A bot sees an app's name, its accounts' labels and whose they are, and
  calls tools; the Worker adds the token as the request leaves. The computer's egress keeps signing reads and git's
  transport only, so a write still goes through a tool the approvals gate can ask about. A token a service echoes back is
  cut from what the bot reads, as today.
- **Every MCP tool stays outward** (`mcpOutward`): the gate asks before each call until an Allow rule says otherwise.
- **Accounts belong to whoever connected them.** A run answering someone other than an account's owner (a Slack
  thread, an email, a teammate when a workspace has members) asks the owner with an **Allow** card before it uses that
  account, reads included, as Grok Bot's Team Bots do.
- **The callback is a webhook in all but name**: one-time state, a browser-bound cookie, a 10-minute expiry, `iss`
  checked, PKCE always, and no redirect anywhere but the deployment's own pages. Its pages carry
  `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, so the code and state go nowhere.
- **Scopes are the catalog's**, reviewed in code, and the least the app's tools need; a custom connector asks for what
  the server's metadata lists.
- **A deployment's `SECRETS_KEY` remains the root.** Rotating it makes every account **Disconnected**, and each signs in
  again with **Reconnect**.

## Order of work

### Phase 1: no provider registration

Everything here works on today's deployments with no owner step, because it signs in only to MCP servers that let a
client register itself, and to custom connectors with the person's own client. Every phase 1 server takes dynamic
client registration, so phase 1 registers that way; the client metadata document is served, and preferred where a
server takes one, only once the owner approves publishing it (owner ask 3).

1. The apps model: `app.apps`, the catalog module, statuses, the migration of today's connectors and servers, and the
   API's new operations beside the old.
2. OAuth for MCP servers: the `OAuthClientProvider` over the Session's documents, the sign-in record, the start and
   callback routes under `/api/hooks/oauth`, the client metadata document, refresh on use with one refresh per account,
   revocation on remove.
3. **Connect apps** in the app: the catalog, an app's page with **Add**, **Authenticate**/**Authorize**, **Reconnect**,
   **Accounts** with **Add Another Account** and labels, **Remove**, and **Add a custom connector** with Grok Bot's
   fields; the vault moves to **Settings → Vault**.
4. The Connect card (`connect_app`), `add_app`, `add_mcp_server`, and the `app_account` and `account` arguments.
5. The first catalog: the hosted MCP servers that need no registration by us (table below), each proven by a sign-in
   on the verify deployment before it is listed.

### Phase 2: providers that need an app registered by the owner

The catalog entries of kind `api`, and hosted MCP servers that accept only pre-registered clients. Each needs the owner
to register an OAuth app with the provider and set its client id and secret as Worker secrets
(`OAUTH_<PROVIDER>_CLIENT_ID`, `OAUTH_<PROVIDER>_CLIENT_SECRET`); an entry whose secrets are not set is hidden from the
catalog. They come in the order the owner chooses.

## The first catalog

Checked on 2026-11-21. Each hosted MCP server's protected resource metadata and authorization server metadata were
fetched live (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`); Linear's, Notion's
and GitHub's were checked a second time while this record was written.

**Phase 1: hosted MCP servers that take a client with no registration by us**

| App                             | Server                             | How a client registers         | Notes                                                                                                                                                                 |
| ------------------------------- | ---------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linear                          | `https://mcp.linear.app/mcp`       | Metadata document or DCR; S256 | Public clients allowed ([Linear MCP](https://linear.app/docs/mcp))                                                                                                    |
| Notion                          | `https://mcp.notion.com/mcp`       | Metadata document or DCR; S256 | Several accounts (Grok Bot's own example) ([Notion MCP](https://developers.notion.com/docs/get-started-with-mcp))                                                     |
| Sentry                          | `https://mcp.sentry.dev/mcp`       | Metadata document or DCR       | "All connections use OAuth" ([Sentry MCP](https://docs.sentry.io/product/sentry-mcp/))                                                                                |
| Jira and Confluence (Atlassian) | `https://mcp.atlassian.com/v2/mcp` | Metadata document or DCR       | v1 moves to v2 on 2027-03-01 ([Atlassian MCP](https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/))             |
| Stripe                          | `https://mcp.stripe.com`           | DCR, public client             | A refresh token ends 14 days after sign-in however often it is used, so it shows **Disconnected** then, as Grok Bot warns ([Stripe MCP](https://docs.stripe.com/mcp)) |
| Cloudflare                      | `https://mcp.cloudflare.com/mcp`   | Metadata document or DCR       | ([Cloudflare MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/))                                               |
| Vercel                          | `https://mcp.vercel.com`           | Metadata document or DCR       | Connects "without a review" by metadata document ([Vercel MCP](https://vercel.com/docs/mcp/vercel-mcp))                                                               |
| Supabase                        | `https://mcp.supabase.com/mcp`     | DCR                            | ([Supabase MCP](https://supabase.com/docs/guides/getting-started/mcp))                                                                                                |
| PayPal                          | `https://mcp.paypal.com/mcp`       | DCR                            |                                                                                                                                                                       |
| Intercom                        | `https://mcp.intercom.com/mcp`     | DCR                            | Grok Bot asks for a computer to connect it on the phone                                                                                                               |
| Canva                           | `https://mcp.canva.com/mcp`        | Metadata document or DCR       |                                                                                                                                                                       |
| monday.com                      | `https://mcp.monday.com/mcp`       | Metadata document or DCR       |                                                                                                                                                                       |
| Todoist                         | `https://ai.todoist.net/mcp`       | Metadata document or DCR       |                                                                                                                                                                       |

Each is listed only after a sign-in on the verify deployment proves it: no client here has yet registered with any of
them, so a server's redirect-URI policy at registration is untested.

**Phase 2: providers that need an app registered by the owner**

| App                                                        | What the owner registers, where                                                                                                                                                                                   | Review and cost                                                                                                                                                                                                                                                                                                                                                                                                     | Tokens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Hosted MCP                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub                                                     | A **GitHub App** (not an OAuth App) at github.com → Settings → Developer settings → GitHub Apps, with expiring user tokens, the callback URL of each deployment (up to 10), and the permissions the catalog lists | None; free. An organization owner approves installing it on an org                                                                                                                                                                                                                                                                                                                                                  | User token 8 hours, refresh token 6 months; PKCE S256 with the client secret ([user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). A GitHub App's user token can do only what both the person and the app can ([differences](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps)); an OAuth App's never expires and its scopes are coarse | `https://api.githubcopilot.com/mcp/` takes no DCR (its authorization server, `github.com/login/oauth`, lists no `registration_endpoint`), so the same app's client signs in to it ([GitHub MCP setup](https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/set-up-the-github-mcp-server)); whether it takes a GitHub App's `ghu_` token is to prove on verify |
| Slack                                                      | A Slack app at api.slack.com/apps with user scopes, token rotation on, HTTPS redirect URLs                                                                                                                        | None for an unlisted app; free. Marketplace review is optional, but an unlisted app gets lower `conversations.history`/`replies` rate limits ([2025-05-29 change](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps))                                                                                                                                                         | With rotation, a user token lasts 12 hours and each refresh replaces the refresh token ([token rotation](https://docs.slack.dev/authentication/using-token-rotation)). Posts as the person, as Grok Bot's Slack app does                                                                                                                                                                                                                                                                                      | `https://mcp.slack.com/mcp`: no DCR, and "only directory-published apps or internal apps may use MCP" ([Slack MCP](https://docs.slack.dev/ai/slack-mcp-server)), so our entry is `api`: the Web API with the user token, through `http_request` and catalog tools                                                                                                           |
| Google (Gmail, Calendar, Drive, Docs, Sheets)              | An OAuth client (web application) in a Google Cloud project → Google Auth Platform, the redirect URIs exactly, the scopes, a brand (name, logo, privacy policy URL)                                               | Free. Brand verification always; sensitive scopes (most Calendar and Drive ones) need app verification; restricted scopes (reading Gmail) also need an annual CASA security assessment by a third-party assessor, paid to them ([restricted scopes](https://support.google.com/cloud/answer/13464321)). An unverified app is capped at 100 users and shows Google's warning; in Testing, refresh tokens last 7 days | Refresh token with `access_type=offline`, ended after 6 months unused; at most 100 per account and client ([OAuth 2.0](https://developers.google.com/identity/protocols/oauth2)); revoked at `https://oauth2.googleapis.com/revoke`                                                                                                                                                                                                                                                                           | `gmailmcp.googleapis.com`, `drivemcp.googleapis.com` are a Developer Preview needing our own client marked for an AI agent ([Workspace MCP](https://developers.google.com/workspace/guides/configure-mcp-servers)); our entry is `api` until they are generally available                                                                                                   |
| Microsoft 365 (Outlook, Outlook Calendar, OneDrive, Teams) | An app registration in the Microsoft Entra admin center, multitenant and personal accounts, the redirect URIs, delegated Graph permissions                                                                        | Free. Without publisher verification (a Microsoft AI Cloud Partner Program ID) user consent to a multitenant app can be blocked, and some permissions always need a tenant admin ([publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview)): that is Grok Bot's "admin needs to approve" page                                                            | Access token 60–90 minutes; refresh token 90 days, replaced on use ([refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens)); no RFC 7009 endpoint, so **Remove** deletes our copy and links to the account's app permissions page                                                                                                                                                                                                                                         | Microsoft's MCP Server for Enterprise covers directory queries, not mail; none for mail yet; our entry is `api` (Graph)                                                                                                                                                                                                                                                     |
| HubSpot, Asana                                             | A developer app with the provider (HubSpot's developer platform; Asana's developer console)                                                                                                                       | Free                                                                                                                                                                                                                                                                                                                                                                                                                | Per provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Hosted servers take no DCR ([HubSpot MCP](https://developers.hubspot.com/mcp), [Asana MCP](https://developers.asana.com/docs/using-asanas-mcp-server)): the owner's client signs in to them                                                                                                                                                                                 |
| Box                                                        | Nothing by the owner: each Box customer's admin creates the integration and gives a client id and secret                                                                                                          | —                                                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A custom connector with the customer's **Client ID** and **Client Secret** ([Box MCP](https://developer.box.com/guides/box-mcp/remote/))                                                                                                                                                                                                                                    |
| Figma                                                      | Not possible yet: "Only clients listed in the Figma MCP catalog … can connect" ([Figma MCP](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/))                                      | Figma's waitlist                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Left out                                                                                                                                                                                                                                                                                                                                                                    |

## What needs the owner

Phase 1 can be built with no owner action: asks 1 to 3 are decisions that shape it, each with a default that needs
nothing, and asks 4 to 10 are phase 2. Each says what I recommend.

1. **Accept this record**, Grok Bot's words included: **Connected apps & vault** becomes **Connect apps**, and the vault
   moves to **Settings → Vault**. Recommended.
2. **The callback stays under the existing `/api/hooks` bypass** (`/api/hooks/oauth/start/<sign-in>`,
   `/api/hooks/oauth/callback`, `/api/hooks/oauth/client.json`), so no new public path and no new Access application is
   needed. The alternative, `/api/oauth/*`, needs a new Access bypass application on every deployment, which the owner
   creates. Recommended: `/api/hooks`.
3. **The client metadata document is public**: on each deployment, `https://<host>/api/hooks/oauth/client.json` shows
   the app's name, its redirect URI and, when given, a logo and a home page to anyone, and every provider's consent
   screen shows that name ("pi-superagent wants to access your Linear account"). Approve publishing it, and choose the
   name and logo. Until then, phase 1 registers by dynamic client registration, which publishes nothing.
   Recommended: approve it, with the name pi-superagent and no logo for now.
4. **Which hostnames are deployments**: production, the verify deployment, the shared Ravn deployment, and
   `localhost` for development. Each phase 2 registration lists one redirect URI per hostname; phase 1 needs nothing.
5. **Register a GitHub App** for connectors (phase 2, first): free, at github.com → Settings → Developer settings →
   GitHub Apps, under the owner's account or an organization, with expiring user tokens and one callback URL per
   deployment; then set `OAUTH_GITHUB_CLIENT_ID` and `OAUTH_GITHUB_CLIENT_SECRET` on each deployment. Recommended: yes,
   a new App, not the shared instances' manifest App, so a person's connector and an instance's repository binding stay
   apart. Until then the pasted-token GitHub app keeps working.
6. **Register a Slack app** (phase 2): free, at api.slack.com/apps, unlisted, with token rotation and user scopes for
   reading and posting as the person. Recommended: yes, unlisted, no Marketplace review, accepting the lower history
   rate limits; Slack's hosted MCP stays out of reach without a Marketplace listing, which is publishing and needs
   Slack's review.
7. **Google** (phase 2): a Google Cloud project and OAuth client, free, with a brand (name, logo, privacy policy URL,
   which is published). Calendar and Drive need Google's app verification; Gmail's read scopes need an annual CASA
   assessment, paid to a third-party assessor. Recommended: register it in production status unverified, for the
   owner's own accounts (under 100 users, past Google's warning screen), with Calendar and Drive first, and decide on
   verification and CASA only when someone else needs Gmail.
8. **Microsoft 365** (phase 2): an Entra app registration, free, multitenant with personal accounts. Publisher
   verification needs a Microsoft AI Cloud Partner Program membership. Recommended: register it unverified for the
   owner's own tenant and personal account; skip verification until another organization's people need it.
9. **HubSpot and Asana** (phase 2, later): a developer app each, free. Recommended: only when one is needed.
10. **Order of phase 2.** Recommended: GitHub, Slack, Google, Microsoft.

## Consequences

- **Connected apps & vault** becomes **Connect apps** and **Settings → Vault**; the "GitHub / Slack / Other API / MCP
  server / Login" buttons give way to the catalog and **Add a custom connector**.
- The `Connector` type and its host rule stay as the signing core; an account is what signs, and an app groups its
  accounts and tools.
- `src/instance-github.ts` (the shared instances' GitHub App manifest flow) is unchanged: it binds a repository to an
  instance, not an account to a workspace.
- Out of scope: 1Password, Grok Bot's Email app beyond listing the workspace's address, team connector policy, shared
  logins on Team Bots, and payment wallets.
