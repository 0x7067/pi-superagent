import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const SANDBOX_BUILD_CONFIG = "vite.sandboxes.config.ts";
const IMAGES = [{ key: "browser", dir: "browser", repository: "pi-superagent-browser" }];

function inside(path, directory) {
  const nested = relative(directory, path);
  return nested !== "" && nested !== ".." && !nested.startsWith(".." + sep) && !isAbsolute(nested);
}

/** Read the Worker Wrangler's Vite plugin just built, including its actual asset directory. */
export function readSandboxBuild(root = process.cwd()) {
  const output = resolve(root, "dist-sandboxes");
  const redirect = resolve(root, ".wrangler/deploy/config.json");
  const configPath = resolve(
    dirname(redirect),
    JSON.parse(readFileSync(redirect, "utf8")).configPath,
  );
  const worker = dirname(configPath);
  if (basename(configPath) !== "wrangler.json" || dirname(worker) !== output) {
    throw new Error("The Wrangler deploy redirect does not select a Worker in dist-sandboxes");
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (config.no_bundle !== true) {
    throw new Error("The sandbox release requires the Vite build to set no_bundle");
  }
  const assets =
    config.assets?.directory === undefined ? undefined : resolve(worker, config.assets.directory);
  if (assets !== undefined && !inside(assets, output)) {
    throw new Error("The sandbox assets directory must be within dist-sandboxes");
  }
  return { root, output, configPath, config, worker, assets };
}

/** Use the same image tree tags for the registry and the Worker release. */
export function sandboxImages(root, pinned) {
  const git = (args, env) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  if (pinned)
    return IMAGES.map((image) => ({ ...image, tag: git(["rev-parse", `HEAD:${image.dir}`]) }));

  // A hand deploy builds the on-disk Docker context. Leave the person's Git index alone.
  const temporary = mkdtempSync(join(tmpdir(), "sandbox-images-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temporary, "index") };
    git(["read-tree", "HEAD"], env);
    git(["add", "--all", "--", ...IMAGES.map(({ dir }) => dir)], env);
    const tree = git(["write-tree"], env);
    return IMAGES.map((image) => ({ ...image, tag: git(["rev-parse", `${tree}:${image.dir}`]) }));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function buildFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return buildFiles(path);
    if (entry.isFile()) return [path];
    throw new Error(`Unexpected sandbox build output: ${path}`);
  });
}

function sortObjectKeys(_key, value) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  }
  return value;
}

/** Fingerprint the effective config, uploaded files, and container image identities. */
export async function sandboxReleaseTag(build, pinImages) {
  const { root, output, configPath, config, worker, assets } = build;
  const files = new Set(buildFiles(worker));
  // Vite uses this manifest during the build. Wrangler does not upload it with the Worker.
  files.delete(join(worker, ".vite", "manifest.json"));
  if (assets !== undefined) for (const file of buildFiles(assets)) files.add(file);

  // The Vite plugin records where it read the source config. Neither path is deployed.
  const { configPath: _generated, userConfigPath: _source, ...effective } = config;
  const release = createHash("sha256");
  release.update(JSON.stringify(["config", effective], sortObjectKeys));

  for (const file of [...files].sort()) {
    if (file === configPath) continue;
    const content = createHash("sha256");
    for await (const bytes of createReadStream(file)) content.update(bytes);
    release.update(
      JSON.stringify([relative(output, file).split(sep).join("/"), content.digest("hex")]),
    );
  }
  for (const { key, repository, tag } of sandboxImages(root, pinImages)) {
    release.update(JSON.stringify(["image", key, repository, tag]));
  }
  return release.digest("hex").slice(0, 12);
}
