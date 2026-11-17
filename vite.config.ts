import { cloudflare } from "@cloudflare/vite-plugin";
import { createReadStream } from "node:fs";
import { cp, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Nimbus's runtimes and tools, served under /_assets. */
const NIMBUS_ASSETS = resolve("node_modules/@nimbus-sh/worker/public/_assets");
/** The opencode terminal app, which the agent never runs: 44 MB left out of every deploy. */
const UNUSED_NIMBUS_ASSETS = new Set(["opencode"]);
const shipped = (path: string): boolean =>
  !UNUSED_NIMBUS_ASSETS.has(relative(NIMBUS_ASSETS, path).split(sep)[0] ?? "");

const MIME: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".html": "text/html",
};

/**
 * Nimbus runs inside this Worker. It loads its runtimes from the Worker's static assets, so the build copies them next
 * to the web app and the dev server serves them. Its package also says it has no side effects, but the module that
 * registers its supervisor at startup does: the build keeps it, and fails when it is gone.
 */
function nimbus(): Plugin {
  return {
    name: "nimbus",
    enforce: "pre",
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
    configureServer(server) {
      server.middlewares.use("/_assets/", (request, response, next) => {
        const file = join(
          NIMBUS_ASSETS,
          decodeURIComponent((request.url ?? "/").split("?")[0] ?? "/"),
        );
        if (!file.startsWith(NIMBUS_ASSETS + sep) || !shipped(file)) return next();
        stat(file).then(
          (info) => {
            if (!info.isFile()) return next();
            response.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
            createReadStream(file).pipe(response);
          },
          () => next(),
        );
      });
    },
    async writeBundle(options, bundle) {
      if (this.environment.name === "client") {
        await cp(NIMBUS_ASSETS, join(options.dir ?? "dist/client", "_assets"), {
          recursive: true,
          filter: shipped,
        });
        return;
      }
      const startup = /\b\w+\(\{\s*supervisorEntrypoint:\s*["']SupervisorRPC["']/;
      const kept = Object.values(bundle).some(
        (chunk) => chunk.type === "chunk" && startup.test(chunk.code),
      );
      if (!kept)
        this.error("Nimbus startup was removed: the built Worker must register SupervisorRPC.");
    },
  };
}

// The Worker serves the Exact app's web build (app/dist, from `pnpm app:build`) as its static assets, and Nimbus's.
export default defineConfig(({ command }) => {
  // The dev server is the local Worker of `env.verify` (README, "Run it locally"); a build names its target itself.
  if (command === "serve") process.env.CLOUDFLARE_ENV ??= "verify";
  return {
    publicDir: "app/dist",
    plugins: [nimbus(), cloudflare()],
    // Nimbus's isolates call the dev server under this name.
    server: { allowedHosts: ["nimbus-internal.invalid"] },
  };
});
