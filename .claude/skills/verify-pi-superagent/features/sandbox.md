# Nimbus sandbox

```sh
NIMBUS_ENDPOINT=https://pi-superagent-nimbus.<account-subdomain>.workers.dev NIMBUS_JWT_SECRET=… node scripts/nimbus-probe.mjs
```

`NIMBUS_JWT_SECRET` is the one in `.dev.vars`.

Pass: `echo`, `node --version` and `git --version` exit 0; `git clone` completes; the written file reads back and
`stat:` shows it; the commit appears in `git log`; `sleep 5` with a one-second deadline exits 124 (`command timed out
after 1000ms`); `destroy` answers `"ok":true`.
