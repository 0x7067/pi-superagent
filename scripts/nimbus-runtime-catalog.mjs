import { parseRuntimeManifest } from "@nimbus-sh/core/runtime/runtime-manifest.js";
import { catalogKey } from "@nimbus-sh/worker/runtime/catalog";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** @param {"python-fallback" | "selfhost"} target */
export function installedRuntimeCatalog(target) {
  const fallback = target === "python-fallback";
  const python = "@nimbus-sh/runtime-cpython";
  // Python was first in existing self-host catalogs. Keep their bytes and reuse the seeded catalog.
  const packages = [python];
  if (!fallback) {
    const pinned = Object.keys(require("../package.json").devDependencies);
    packages.push(
      ...pinned.filter((name) => name.startsWith("@nimbus-sh/runtime-") && name !== python),
    );
  }
  const assets = [];
  const runtimes = {};
  for (const pkg of packages) {
    const manifestPath = require.resolve(`${pkg}/manifest.json`);
    const bytes = readFileSync(manifestPath);
    const { name, version, license, files } = parseRuntimeManifest(
      JSON.parse(bytes.toString("utf8")),
    );
    const manifest = `manifests/${name}-${version}.json`;
    for (const { content } of files)
      assets.push({ key: content, path: join(dirname(manifestPath), content) });
    assets.push({ key: manifest, path: manifestPath, type: "application/json" });

    const entry = { manifest, manifest_sha256: sha256(bytes) };
    const size = { size_bytes: files.reduce((total, file) => total + file.size, 0) };
    // The two existing catalogs order these fields differently. Their pin hashes the serialized bytes.
    runtimes[name] = {
      default: version,
      versions: {
        [version]: fallback ? { ...entry, ...size, license } : { ...entry, license, ...size },
      },
    };
  }

  const bytes = JSON.stringify({ version: 1, runtimes });
  const pin = sha256(bytes);
  return { pin, key: catalogKey(pin), assets, bytes };
}
