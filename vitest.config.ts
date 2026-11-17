import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // src/index.ts re-exports Nimbus's classes for the deployed Worker; tests run without them (see the stand-in below).
  resolve: { alias: { "@nimbus-sh/sdk/entrypoints": "./test/nimbus-entrypoints.ts" } },
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  // The first request of a file loads the whole Worker module graph, which takes several seconds untransformed.
  test: {
    fsModuleCache: false,
    // scripts/exact-setup.mjs fetches Exact into these git-ignored directories; their test files are not ours.
    exclude: [...configDefaults.exclude, ".exact/**", ".exact.tmp-*/**"],
    // `--changed` (CI on a pull request) runs every test when one of these changes: no import leads to them.
    forceRerunTriggers: [
      ...configDefaults.forceRerunTriggers,
      "**/wrangler.jsonc",
      "**/pnpm-lock.yaml",
    ],
    testTimeout: 30_000,
    // Guards against flaky tests: a random order each run, no second attempts, and no state carried between tests.
    sequence: { shuffle: true },
    retry: 0,
    allowOnly: false,
    passWithNoTests: false,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          OPENDESIGN_API_KEY: "test-opendesign-key",
          OPENROUTER_API_KEY: "test-openrouter-key",
          GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
          // The session suites exercise the chat protocol; test/auth.test.ts covers who gets in.
          AUTH: "off",
          // wrangler.jsonc names the live deployment's repository and Access app; tests serve none unless they say so.
          GITHUB_REPO: "",
          GITHUB_BOT_LOGIN: "",
          ACCESS_TEAM_DOMAIN: "",
          ACCESS_AUD: "",
        },
        // Tests give subagents an in-memory sandbox; nothing reaches Nimbus. Its Durable Object is a stand-in that
        // refuses every call, so a sandbox a test leaves behind fails at once instead of booting a real one.
        durableObjects: {
          NIMBUS_SESSION: { className: "NimbusSession", scriptName: "nimbus-unavailable" },
        },
        workers: [
          {
            name: "nimbus-unavailable",
            modules: true,
            compatibilityDate: "2026-09-23",
            durableObjects: { NIMBUS_SESSION: "NimbusSession" },
            script: `
              import { DurableObject } from "cloudflare:workers";
              export class NimbusSession extends DurableObject {
                fetch() {
                  return new Response("Nimbus is not available in tests", { status: 503 });
                }
              }
              export default { fetch: () => new Response(null, { status: 404 }) };
            `,
          },
        ],
      },
    }),
  ],
});
