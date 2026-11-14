import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The Worker serves the Exact app's web build (app/dist, from `pnpm app:build`) as its static assets.
export default defineConfig({
  publicDir: "app/dist",
  plugins: [cloudflare()],
});
