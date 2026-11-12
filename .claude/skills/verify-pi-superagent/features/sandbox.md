# Nimbus sandbox

```sh
NIMBUS_ENDPOINT=https://<nimbus-worker> NIMBUS_JWT_SECRET=… node scripts/nimbus-probe.mjs
```

Pass: `echo`, `node --version` and `git --version` exit 0; `git clone` completes; the written file reads back; the
commit appears in `git log`; `sleep 5` with a one-second deadline exits 124; `destroy` answers `"ok":true`.
