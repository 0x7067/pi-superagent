# Vendored pi-durable transcript

`transcript.ts` comes from `packages/durable/src/harness/transcript.ts` in
[pi-durable v1.5.2](https://github.com/earendil-works/pi/blob/b4afdddf44e059c67ccf5097e5317d913521b470/packages/durable/src/harness/transcript.ts),
under the accompanying MIT license. The local changes replace relative type imports with public type imports,
inline `idFromNumber` from upstream `packages/durable/src/ids.ts`, and extract the synchronous range operations
under the async facade. Both paths use the same upstream range algorithm. Exact stages sends synchronously and its
socket reply publishes the updated resource, so its adapter uses `TranscriptRanges` directly in `app/app.ts`.

Exact captures the import graph before tree-shaking. A real app build rejects the package root for reaching Node's
`process` and `Buffer`, and 1.5.2 publishes no transcript subpath. When a supported portable synchronous range API builds
and runs on web, iOS and macOS, switch the import, run the history and reconnect tests, and remove this directory.
