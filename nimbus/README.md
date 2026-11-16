# nimbus

The Nimbus sandbox Worker, `pi-superagent-nimbus`. The agent Worker reaches it through the `NIMBUS` service binding,
and subagent tools run in it. [`src/index.ts`](src/index.ts) is Nimbus's stock handler with one sandbox: the runtimes
it may install and the `sandbox` tool namespace.

## Deploy

```sh
CLOUDFLARE_ACCOUNT_ID=<account-id> NIMBUS_JWT_SECRET=<hex> ./deploy.sh
```

[`deploy.sh`](deploy.sh) installs the packages, runs `nimbus setup cloudflare`, deploys, and sets `JWT_SECRET` to
`NIMBUS_JWT_SECRET`, the value the agent Worker signs sandbox tokens with. Setup prints `NIMBUS_RUNTIME_CATALOG_SHA256`;
set it in `wrangler.jsonc`'s `vars` and run `npx wrangler deploy` again. `nimbus install` reads the runtime catalog
by that digest.

If setup reports Cloudflare R2 error 10042, enable R2 in the Cloudflare dashboard once for the account and run
`deploy.sh` again.

[Nimbus docs](https://nimbus-os.dev/docs/)
