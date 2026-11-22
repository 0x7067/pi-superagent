import { cloudflare } from "@cloudflare/vite-plugin";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Nimbus's runtimes and tools, served under /_assets. */
const NIMBUS_ASSETS = resolve("node_modules/@nimbus-sh/worker/public/_assets");
/** The opencode terminal app, which the agent never runs: 44 MB left out of every deploy. */
const UNUSED_NIMBUS_ASSETS = new Set(["opencode"]);
/** The sandbox Worker's public directory: Nimbus's assets alone, copied in before each build and dev server. */
const PUBLIC = resolve(".wrangler/sandboxes-public");

/** Stage the pinned Python package without storing its binaries in Git. */
function stagePythonFallback() {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("@nimbus-sh/runtime-cpython/manifest.json");
  const manifestBytes = readFileSync(manifestPath);
  const { name, version, license, files } = JSON.parse(manifestBytes.toString("utf8")) as {
    name: string;
    version: string;
    license: string;
    files: { content: string; size: number }[];
  };
  const manifest = "manifests/" + name + "-" + version + ".json";
  const catalog = JSON.stringify({
    version: 1,
    runtimes: {
      [name]: {
        default: version,
        versions: {
          [version]: {
            manifest,
            manifest_sha256: sha256(manifestBytes),
            size_bytes: files.reduce((total, file) => total + file.size, 0),
            license,
          },
        },
      },
    },
  });
  const pin = sha256(catalog);
  const config = readFileSync("wrangler.sandboxes.jsonc", "utf8");
  const pins = [...config.matchAll(/"NIMBUS_RUNTIME_FALLBACK_CATALOG_SHA256": "([a-f0-9]{64})"/gu)];
  if (pins.length !== 2 || pins.some(([, value]) => value !== pin)) {
    throw new Error("Python fallback catalog pin in wrangler.sandboxes.jsonc must match " + pin);
  }

  const destination = (key: string) => {
    const path = join(PUBLIC, "_assets", "runtime-fallback", key);
    mkdirSync(dirname(path), { recursive: true });
    return path;
  };
  writeFileSync(destination("catalog/sha256/" + pin + ".json"), catalog);
  writeFileSync(destination(manifest), manifestBytes);
  for (const { content } of files) {
    cpSync(join(dirname(manifestPath), content), destination(content));
  }
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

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
      stagePythonFallback();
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
