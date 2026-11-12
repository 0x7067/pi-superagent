import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  // The first request of a file loads the whole Worker module graph, which takes several seconds untransformed.
  test: {
    fsModuleCache: false,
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
          OPENROUTER_API_KEY: "test-openrouter-key",
          NIMBUS_JWT_SECRET: "test-secret",
          GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
          // The session suites exercise the chat protocol; test/auth.test.ts covers who gets in.
          AUTH: "off",
        },
        // Tests give subagents an in-memory sandbox; nothing reaches the Nimbus Worker.
        serviceBindings: {
          NIMBUS: () => new Response("Nimbus is not available in tests", { status: 503 }),
        },
      },
    }),
  ],
});
