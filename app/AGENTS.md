# app: an Exact app

From the repository root, run `pnpm app:exact --help` to prepare the pinned SDK and link `app/.exact/checkout`.
Use `pnpm app:exact <verb>` for Exact commands. The launcher sets `EXACT_FEEDBACK=0`; this project keeps no diary
and sends no feedback to Exact's maintainers.

A screen's view and logic go in a file of their own: the root AGENTS.md's "Where code goes" names it.

For Contract changes, read `.exact/checkout/docs/start-here.md` from this directory. Use
`pnpm app:exact contract vocab <name>` for a keyword or `pnpm app:exact docs <heading words>` for a guide section.

Run `pnpm app:test <file>.test.contract` from the repository root. Exact starts a fresh fixture for each case;
`POST /test/mode` selects a scenario or changes fixture state within the case.

A platform's own input — the layout viewport the keyboard leaves, a rotation, a connection that stops delivering
without closing — is fed to the app's own code path in `platform.test.contract`, which says how each one is. None of
them proves that a device reports it: the pull request names that half, as the root AGENTS.md's rule on device-reported
behaviour says.

For SDK upgrades, follow [the upgrade notes](../docs/research/exact-upgrade.md). This project owns its launcher
and manifest; Exact's scaffold updater would overwrite the launcher.
