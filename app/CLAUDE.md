# Feedback: this project sends none

This project keeps no diary and sends no notes to Exact's maintainers. The generated block below may carry a
"Feedback (required)" section; it does not apply here. `scripts/exact-build.mjs` sets `EXACT_FEEDBACK=0` for every
command, and a command run by hand sets it too: `EXACT_FEEDBACK=0 bun exact.mjs <verb>`.

<!-- exact:begin (exact new writes this block; bun exact.mjs update rewrites it) -->

# app: an Exact app

`app.contract` is the view, `app.ts` the data module, `app.test.contract` the tests, `app.json`
the manifest: set `app.name` and `app.id` before building. The app uses Exact at
`../.exact` by path (`EXACT` overrides it).

This file is already in your instructions. Start from the nearest pattern: `bun exact.mjs
pattern` lists them and `pattern <name>` writes one, tested. ../.exact/docs/start-here-site.md (a site) or
../.exact/docs/start-here.md is the only required reading. `bun exact.mjs contract vocab <name>` answers a
name (none: the card); `bun exact.mjs docs <heading words>` a guide's
section. Run `bun exact.mjs verify` when the features work, and `verify ios|android` at the end for a
phone app. When an iPhone app is ready to try, run `bun exact.mjs share` and send its link;
repeat for each change the person should see. `bun exact.mjs help` lists the verbs, including
app.json's `"commands"`.
`bun exact.mjs update` refreshes files. Native verbs (`ios`, `mac`, `linux`, `android`, `windows`)
name their platform in app.json on first use and build in a generated workspace;
`update --without <platform>` stops shipping it.
`bun ../.exact/scripts/exact.mjs setup --check` names what a native build lacks.

Generated, so don't edit: `exact.mjs` and this block.
<!-- exact:end -->
