import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  test: { fsModuleCache: false },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          OPENROUTER_API_KEY: "test-openrouter-key",
          NIMBUS_JWT_SECRET: "test-secret",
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
