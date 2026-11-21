import { cloudflare } from "@cloudflare/vite-plugin";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { defineConfig } from "vite";

// The Worker serves the Exact app's web build (app/dist, from `pnpm app:build`) as its static assets. The sandboxes
// its workers run in are another Worker (vite.sandboxes.config.ts).
export default defineConfig(({ command }) => {
  // The dev server is the local Worker of `env.verify` (README, "Run it locally"); a build names its target itself.
  if (command === "serve") process.env.CLOUDFLARE_ENV ??= "verify";
  // Keep the port stable across reloads, including while DevTools is attached.
  const checkout = realpathSync(import.meta.dirname);
  const digest = createHash("sha256").update(checkout).digest();
  const inspectorPort = 10_000 + (digest.readUInt32BE(0) % 20_000);
  return {
    publicDir: "app/dist",
    plugins: [cloudflare({ inspectorPort })],
  };
});
