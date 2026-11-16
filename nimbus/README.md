# nimbus

A Nimbus-powered Cloudflare Worker.

## Setup

```bash
npm install
CLOUDFLARE_ACCOUNT_ID=<account-id> npx @nimbus-sh/cli setup cloudflare --name pi-superagent-nimbus
# add the NIMBUS_RUNTIME_CATALOG_SHA256 that setup prints to "vars" in wrangler.jsonc
npx wrangler secret put JWT_SECRET      # paste a 32+ char hex secret
npx wrangler deploy
```

`nimbus install` reads the runtime catalog by that digest. Then visit the URL
wrangler prints.

If setup reports Cloudflare R2 error 10042, enable R2 in the Cloudflare
Dashboard once for this account, then rerun the setup command.

## Session Agent

The session UI includes an Agent surface inside the editor workspace. It can
use the same sandbox tools as the terminal: shell exec, files, runtime
installs, processes, logs, and preview ports.

For user-owned Cloudflare Workers AI quota, create a Cloudflare OAuth client:

- Client Name: Nimbus Agent
- Response Type: Code
- Grant type: Authorization Code
- Token Authentication Method: None

Use this redirect URL:

```
https://pi-superagent-nimbus.your-account.workers.dev/api/nimbus/oauth/callback
```

Set the non-secret values in `wrangler.jsonc`:

```jsonc
"vars": {
  "NIMBUS_CF_OAUTH_CLIENT_ID": "<oauth-client-id>",
  "NIMBUS_CF_OAUTH_SCOPES": "<scope-id-1> <scope-id-2>",
  "NIMBUS_AGENT_MODEL": "@cf/moonshotai/kimi-k2.6",
  "NIMBUS_AGENT_GATEWAY_ID": "default"
}
```

Then store a 32+ character cookie encryption secret. Nimbus uses this to keep
Cloudflare OAuth tokens in encrypted HttpOnly browser cookies instead of
Durable Object storage:

```bash
npx wrangler secret put NIMBUS_AGENT_COOKIE_SECRET
```

For owner-token fallback, set `NIMBUS_CLOUDFLARE_ACCOUNT_ID` in
`wrangler.jsonc` and store `NIMBUS_CLOUDFLARE_API_TOKEN` with
`wrangler secret put`.

## Tokens

By default tokens are enforced because `JWT_SECRET` is set. Mint a token for
an interactive session or remote SDK sandbox:

```bash
JWT_SECRET=<your-secret> npx @nimbus-sh/cli token mint \
  --tenant acme \
  --sub alice \
  --scopes sandbox:use \
  --sid job-123
```

Use the token with `@nimbus-sh/react`, `sessionAttachUrl(...)`, or
`Nimbus.connect({ endpoint, token })`.

Embed in a React app:

```tsx
import { NimbusTerminal } from "@nimbus-sh/react";

<NimbusTerminal
  endpoint="https://pi-superagent-nimbus.your-account.workers.dev"
  token={jwt}
  tenant="acme"
  sub="alice"
/>;
```

## Customize

In `src/index.ts`, keep the generated exports and `nimbusConfig`, then
replace the `export default` block:

```ts
import { issueNimbusToken } from "@nimbus-sh/sdk/token";

export default createNimbusHandler({
  sdk: {
    remote: true,
    config: nimbusConfig,
  },
  hooks: {
    onSessionStart: ({ sessionId, tenantSegment }) => {
      console.log(`session ${sessionId} for ${tenantSegment}`);
    },
  },
  routes: async (req, env) => {
    if (new URL(req.url).pathname === "/api/auth/mint") {
      // Authenticate your application user before minting.
      const { tenant, sub } = await req.json();
      const token = await issueNimbusToken(env, {
        tn: tenant,
        sub,
        scopes: ["sandbox:use"],
      });
      return Response.json({ token });
    }
    return null;
  },
});
```

Docs: https://github.com/AshishKumar4/Nimbus
