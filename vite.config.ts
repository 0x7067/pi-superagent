import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The Worker serves the Exact app's web build (app/dist, from `pnpm app:build`) as its static assets. The sandboxes
// its workers run in are another Worker (vite.sandboxes.config.ts).
export default defineConfig(({ command }) => {
  // The dev server is the local Worker of `env.verify` (docs/operations.md, "Run it locally"); a build names its target itself.
  if (command === "serve") process.env.CLOUDFLARE_ENV ??= "verify";
  return {
    publicDir: "app/dist",
    // The Cloudflare plugin patch preserves the OS-assigned inspector port across Worker reloads.
    plugins: [cloudflare({ inspectorPort: 0 })],
  };
});
