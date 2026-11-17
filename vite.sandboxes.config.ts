import { cloudflare } from "@cloudflare/vite-plugin";
import { cpSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Nimbus's runtimes and tools, served under /_assets. */
const NIMBUS_ASSETS = resolve("node_modules/@nimbus-sh/worker/public/_assets");
/** The opencode terminal app, which the agent never runs: 44 MB left out of every deploy. */
const UNUSED_NIMBUS_ASSETS = new Set(["opencode"]);
/** The sandbox Worker's public directory: Nimbus's assets alone, copied in before each build and dev server. */
const PUBLIC = resolve(".wrangler/sandboxes-public");

/**
 * Nimbus runs in this Worker and loads its runtimes from the Worker's static assets: they are its public directory.
 * Its package also says it has no side effects, but the module that registers its supervisor at startup does: the
 * build keeps it, and fails when it is gone.
 */
function nimbus(): Plugin {
  return {
    name: "nimbus",
    enforce: "pre",
    config() {
      rmSync(PUBLIC, { recursive: true, force: true });
      cpSync(NIMBUS_ASSETS, join(PUBLIC, "_assets"), {
        recursive: true,
        filter: (path) =>
          !UNUSED_NIMBUS_ASSETS.has(relative(NIMBUS_ASSETS, path).split(sep)[0] ?? ""),
      });
    },
    transform(code, id) {
      if (
        /\/@nimbus-sh\/(?:worker\/dist\/index|sdk\/dist\/entrypoints)\.js$/.test(
          id.replaceAll("\\", "/"),
        )
      ) {
        return { code, map: null, moduleSideEffects: "no-treeshake" };
      }
      return undefined;
    },
    writeBundle(_options, bundle) {
      if (this.environment.name === "client") return;
      const startup = /\b\w+\(\{\s*supervisorEntrypoint:\s*["']SupervisorRPC["']/;
      const kept = Object.values(bundle).some(
        (chunk) => chunk.type === "chunk" && startup.test(chunk.code),
      );
      if (!kept)
        this.error("Nimbus startup was removed: the built Worker must register SupervisorRPC.");
    },
  };
}

// The sandbox Worker (wrangler.sandboxes.jsonc), built and run apart from the agent: `pnpm sandboxes:build`,
// `pnpm sandboxes:dev`, `pnpm sandboxes:deploy`.
export default defineConfig(({ command }) => {
  // The dev server is the sandboxes of the local `env.verify` agent; a build names its target itself.
  if (command === "serve") process.env.CLOUDFLARE_ENV ??= "verify";
  return {
    publicDir: PUBLIC,
    build: { outDir: "dist-sandboxes" },
    // No inspector: `pnpm dev` starts this beside the agent's dev server, which takes the inspector port.
    plugins: [
      nimbus(),
      cloudflare({ configPath: "./wrangler.sandboxes.jsonc", inspectorPort: false }),
    ],
    // Nimbus's isolates call the dev server under this name.
    server: { allowedHosts: ["nimbus-internal.invalid"] },
  };
});
