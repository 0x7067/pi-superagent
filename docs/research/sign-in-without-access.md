# Sign-in without Cloudflare Access

Research date: 2026-11-17. The question: if pi-superagent runs somewhere other than Cloudflare (OpenOrange or workerd on
a boat VM, see `docs/research/nimbus-on-openorange.md`, PR #62 and PR #73), what replaces Cloudflare Access for signing
people in? Paths without a URL are files in this repository.

## Bottom line

- **Recommended: "Sign in with GitHub" in the Worker itself.**
  - The Worker runs GitHub's OAuth web flow for the browser and the device flow for the macOS and iOS apps.
  - It lets in only GitHub users with write access to `GITHUB_REPO`, and keeps its own signed session cookie.
  - It works unchanged on Cloudflare, OpenOrange, workerd or celld, because it lives in the app.
  - The person's identity becomes their GitHub login, which the agent today has to ask for.
  - Estimated effort: 1–2 days, all in `src/auth.ts`, `src/index.ts` and the app's sign-in screen.
- **Zero-code alternative: Cloudflare Tunnel + Access.** `cloudflared` on the VM keeps today's Access sign-in exactly as
  it is, for free. It needs a domain on Cloudflare (this account has none today), and Cloudflare stays in the request
  path.
- **For one person on their own devices:** Tailscale Serve signs requests in by tailnet identity with no sign-in page.
  GitHub and Slack webhooks still need a separate public entry.
- **Already works today, with no change:** `ADMIN_TOKEN` alone. It is one shared secret with no per-person identity,
  acceptable for a single user only as a stopgap.

## What the app needs from sign-in today

From `src/auth.ts` and `src/index.ts` at `62a7ddf`:

- **Three ways in.** `authorize()` (`src/auth.ts:223-262`) accepts:
  1. a Cloudflare Access JWT, from the `Cf-Access-Jwt-Assertion` header or the `CF_Authorization` cookie, with the
     cookie counting only from the app's own origin (`sameOrigin`, `src/auth.ts:213`);
  2. `ADMIN_TOKEN`;
  3. a 90-day device token (`pst_…`, an HMAC over the email, `src/auth.ts:62-139`).
- **Identity is an email.** `/api/identity` names the person by the part of their Access email before the `@`
  (`src/index.ts:127-135`), and `withVerifiedIdentity` passes it to the session as `x-superagent-identity`.
- **Device tokens come only from an interactive sign-in.** `/api/tokens` mints one only for `via: "access"`
  (`src/index.ts:138-152`), so a device token cannot renew itself. The native apps sign in by pasting one
  (the sign-in view's `Device token` field, `app/app.contract`).
- **Some routes stay public.** `/api/github/webhook` and `/api/slack/events` check their own signatures before
  `authorize()` runs (`src/index.ts:27`, `src/index.ts:52`), so they must stay reachable without sign-in.

A replacement has to give the browser a session, give the native apps a way to get a device token, name the person, and
leave the webhook routes public.

## Constraints of the hosts under consideration

- **boat has no custom domains.** "boat does not support custom domains", and a CNAME to an `on.boat.dev` name does not
  work. Its public URL is `https://<sandbox>-<port>.on.boat.dev`, which carries HTTPS and WebSockets
  ([boat hosting](https://docs.boat.dev/hosting.md)).
- **Access needs a Cloudflare hostname.** Today Access protects `*.workers.dev`. Off Cloudflare, a public hostname for a
  tunnel requires a domain onboarded to Cloudflare as a zone
  ([Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/),
  [community answer](https://community.cloudflare.com/t/why-is-the-subdomain-in-the-hostname-field-and-why-is-there-no-dns-for-my-tunnel/848485)).
  This account has **0 zones**: `GET /zones` returned `count: 0` on 2026-11-17.

## Options

| Option                                            | Works off Cloudflare         | Identity                      | Native apps                                      | Webhooks                                                   | Code change                                             | Cost                                                      |
| ------------------------------------------------- | ---------------------------- | ----------------------------- | ------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------- |
| **Sign in with GitHub** (OAuth web + device flow) | Yes, any host                | GitHub login                  | Device flow, or the existing pasted device token | Unchanged                                                  | 1–2 days                                                | Free                                                      |
| **Cloudflare Tunnel + Access**                    | Yes, `cloudflared` on the VM | Access email (unchanged)      | Unchanged                                        | An Access bypass on the two webhook paths                  | None                                                    | Free (Access free plan for up to 50 users), plus a domain |
| **Tailscale Serve**                               | Yes, `tailscaled` on the VM  | `Tailscale-User-Login` header | Tailscale app on the device                      | A separate public listener or Funnel for the webhook paths | Small: trust the header from the local Serve proxy only | Free (personal)                                           |
| **Passkeys (WebAuthn)**                           | Yes, any host                | A name you register           | Platform passkeys, or the pasted device token    | Unchanged                                                  | 2–4 days                                                | Free                                                      |
| **Email magic link**                              | Yes, any host                | Email                         | Pasted device token                              | Unchanged                                                  | 1–2 days                                                | An email-sending provider                                 |
| **`ADMIN_TOKEN` only**                            | Yes, today                   | None ("admin token")          | Paste the token                                  | Unchanged                                                  | None                                                    | Free                                                      |

### Sign in with GitHub (recommended)

- **How it works.**
  - GitHub's OAuth web application flow sends the browser to GitHub and back to a callback with a code. The Worker
    exchanges the code for a token and reads the user.
  - The device flow covers apps without a browser redirect: the user types a short code at `github.com/login/device`.
  - Both flows are in [Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).
- **Who gets in.** A user whose permission on `GITHUB_REPO` is `write` or higher, checked with the token the app
  already has (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`). That is the same rule the agent already
  applies to teammates who mention it on GitHub (`README.md:26`). An explicit allowlist variable is the simpler
  alternative.
- **Changes.**
  - `src/auth.ts`: a signed session cookie (HMAC, same pattern as the device token), `HttpOnly`, `Secure`,
    `SameSite=Lax`, checked by `authorize()` alongside the Access path. Keep the same-origin rule for WebSockets.
  - `src/index.ts`: `/api/auth/github/start`, `/api/auth/github/callback`, device-flow start and poll routes. Let
    `/api/tokens` mint for `via: "github"` too.
  - `/api/identity`: return the GitHub login, so the agent no longer asks for it.
  - The app's sign-in screen: a "Sign in with GitHub" button on the web. On native, the device code, or the existing
    token field.
  - Secrets: `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `SESSION_SECRET`.
- **Why it wins.** It is portable to every host we are weighing. It adds no service to run. It matches who the app is
  for: people working on one GitHub repository. Access can stay on Cloudflare until cutover, because `authorize()` can
  accept both.

### Cloudflare Tunnel + Access

- **How it works.** `cloudflared` on the VM opens an outbound connection to Cloudflare. A hostname in your zone routes
  through it to the app's local port ([Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/)).
- **What carries over.** Access stays in front exactly as today, so `verifyAccessJwt` keeps working once
  `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` point at the new Access application. The Zero Trust free plan covers up to
  50 users ([Cloudflare blog](https://blog.cloudflare.com/teams-plans/)).
- **What it costs.** It needs a domain on Cloudflare (none on this account today) and an Access bypass policy for
  `/api/github/webhook` and `/api/slack/events`.
- **What it is not.** It keeps Cloudflare in the path, so it is not "fully off Cloudflare". It is the fastest way to
  keep today's sign-in during a move.

### Tailscale Serve

- **Identity.** Tailscale Serve adds `Tailscale-User-Login`, `Tailscale-User-Name` and `Tailscale-User-Profile-Pic`
  to tailnet requests. Funnel traffic, which is public, gets none, and tagged devices get none
  ([Tailscale Serve](https://tailscale.com/kb/1312/serve)).
- **Fit.** Good for one person and their own devices, with nothing to sign in to. The app must listen only on
  localhost, so the headers cannot be forged from outside.
- **Limit.** GitHub and Slack must reach the webhook paths publicly, so those paths need their own public entry: the
  boat URL for a separate small listener, or Funnel.

### Passkeys

- **Libraries.** SimpleWebAuthn's server package supports Node 22+ and Deno 2.4+
  ([SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server)). Running it in workerd is UNVERIFIED; the
  verification itself is WebCrypto.
- **Fit.** No third party at all, but the most code. It needs a registration bootstrap, for example the first passkey
  added with `ADMIN_TOKEN`, credential storage in `SessionIndex` or a new Durable Object, and recovery.

### Email magic link

- **Fit.** Keeps email as the identity, but adds an email-sending provider and a mailbox round trip on every sign-in.
  No advantage over GitHub here.

### `ADMIN_TOKEN` only

- **Fit.** Works today with no change: the web sign-in screen already has a token field (the sign-in view's `Device token` field, `app/app.contract`).
- **Limits.** One shared secret, no per-person name (`/api/identity` returns 404), and no way to revoke one device.

## UNVERIFIED

- SimpleWebAuthn under workerd or OpenOrange.
- Whether boat's public URL passes `Origin` and `Host` through so `sameOrigin()` holds without change. If it rewrites
  them, the session cookie check needs the public origin as a variable.
- Effort figures are estimates from the size of `src/auth.ts` (279 lines) and the routes listed above, not
  measurements.
