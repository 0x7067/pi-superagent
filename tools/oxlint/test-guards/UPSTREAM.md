# test-guards provenance

- Source: `install-test-guards` skill, bundle `b815e3d37a40`
- Installed: 2026-11-12
- Installed at: `tools/oxlint/test-guards/`
- Lint block: `oxlint-test-guards.json` (generic; the package has no Effect dependency), merged into `.oxlintrc.json`
- Test file patterns: the five bundled patterns (`**/*.test.*`, `**/*.spec.*`, `**/test/**`, `**/tests/**`, `**/__tests__/**`); tests live in `test/`
- Vitest settings: the `test` key of `vitest.config.ts`
- Repeat run: `pnpm test:repeat` (`vitest run --repeats 20`), nightly and on demand in `.github/workflows/repeat.yml`
- Baseline: nine per-file overrides after the guards override in `.oxlintrc.json`:
  - `no-restricted-globals` (real timer or `fetch`): `test/alarm.ts`, `test/auth.test.ts`, `test/recovery.test.ts`, `test/subagents.test.ts`, `test/workitems.test.ts`
  - `no-restricted-properties` (`Date.now`): `test/chat.test.ts`, `test/recovery.test.ts`, `test/schedule.test.ts`, `test/tools.test.ts`
  - `vitest/expect-expect`: `test/chat.test.ts`
  - `vitest/no-conditional-expect`: `test/sandbox-env.test.ts`
- Deviations: none in the plugin or the block. `.prettierignore` keeps the formatter off this directory so the hashes below stay valid.

## Files as installed

A file whose `shasum -a 256` still equals its entry here is unchanged since the install.

| File | SHA-256 |
| --- | --- |
| `effect/index.ts` | `e752932beb7f9899528d87a2d0f34743370616225c98d2e49ff0e94694b5f477` |
| `effect/rules/no-live-test-runtime.ts` | `e745aeb93274e16c7e556b1253e095e82a8c9563f56f997c5a052492244abacf` |
| `index.ts` | `8b88b302dab4edd6a0757aca2ead66bca0d012261dbee87187cbddae090ad2cd` |
| `rules/no-current-date.ts` | `c1d57561031f4e1d8c76943b1c286f0478b84c7eadf0d95d326f837114ebc539` |
| `rules/no-focused-or-skipped-tests.ts` | `daa3bea12bf19a993e32ddb42697cee25fedc010928c7bf62195b430fa0d9ed0` |
| `rules/no-test-retries.ts` | `7d65ef2896262534b2623bdbaec0243a46d35de2d2b3b68bac647b11f6255181` |
| `shared/test-api.ts` | `12eae63a5cc5fbe5698a20ac1af551af0e4b26853d5030ae4d6acdb37d5bf472` |
