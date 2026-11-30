import { cloudflare } from "@cloudflare/vite-plugin";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { installedRuntimeCatalog } from "./scripts/nimbus-runtime-catalog.mjs";

/** Nimbus's runtimes and tools, served under /_assets. */
const NIMBUS_ASSETS = resolve("node_modules/@nimbus-sh/worker/public/_assets");
/** The opencode terminal app, which the agent never runs: 44 MB left out of every deploy. */
const UNUSED_NIMBUS_ASSETS = new Set(["opencode"]);
/** The sandbox Worker's public directory: Nimbus's assets alone, copied in before each build and dev server. */
const PUBLIC = resolve(".wrangler/sandboxes-public");

/** Digest of the reviewed Python fallback catalog packaged in both sandbox deployments. */
const PYTHON_FALLBACK_CATALOG_PIN =
  "0e643d4309e482c3cc53f858127213b412bd2e7d65d4247054df8c0cecddb5dd";

type RuntimeCatalog = ReturnType<typeof installedRuntimeCatalog>;

/** Stage the pinned Python package without storing its binaries in Git. */
function stagePythonFallback({ assets, bytes, key }: RuntimeCatalog) {
  const destination = (key: string) => {
    const path = join(PUBLIC, "_assets", "runtime-fallback", key);
    mkdirSync(dirname(path), { recursive: true });
    return path;
  };
  writeFileSync(destination(key), bytes);
  for (const asset of assets) cpSync(asset.path, destination(asset.key));
}

/**
 * Nimbus runs in this Worker and loads its runtimes from the Worker's static assets: they are its public directory.
 * Its package also says it has no side effects, but the module that registers its supervisor at startup does: the
 * build keeps it, and fails when it is gone.
 */
function nimbus(fallback: RuntimeCatalog): Plugin {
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
      stagePythonFallback(fallback);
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
      const startup = /\b\w+\(\{\s*supervisorEntrypoint:\s*(["'`])SupervisorRPC\1/;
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
  const fallback = installedRuntimeCatalog("python-fallback");
  if (fallback.pin !== PYTHON_FALLBACK_CATALOG_PIN) {
    throw new Error("The reviewed Python fallback catalog pin must match " + fallback.pin);
  }
  return {
    publicDir: PUBLIC,
    build: {
      outDir: "dist-sandboxes",
      // Unminified chunks include module comments with the host's pnpm store path.
      minify: true,
      rolldownOptions: {
        output: {
          sourcemapPathTransform(sourcePath) {
            const dependency = sourcePath.lastIndexOf("/node_modules/");
            return dependency === -1 ? sourcePath : sourcePath.slice(dependency + 1);
          },
        },
      },
    },
    // No inspector: `pnpm dev` starts this beside the agent's dev server, which takes the inspector port.
    plugins: [
      nimbus(fallback),
      cloudflare({
        configPath: "./wrangler.sandboxes.jsonc",
        inspectorPort: false,
        config: ({ vars }) => ({
          vars: { ...vars, NIMBUS_RUNTIME_FALLBACK_CATALOG_SHA256: fallback.pin },
        }),
      }),
    ],
    // Nimbus's isolates call the dev server under this name.
    server: { allowedHosts: ["nimbus-internal.invalid"] },
  };
});
