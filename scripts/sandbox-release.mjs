import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { unstable_readConfig } from "wrangler";
import { sandboxLockfile } from "./sandbox-lockfile.mjs";
import { importsOf, localImportTargets } from "./source-imports.mjs";

const CONFIG = "wrangler.sandboxes.jsonc";
export const SANDBOX_BUILD_CONFIG = "vite.sandboxes.config.ts";

function runtimeInputs(root) {
  const files = new Set();
  const pending = [root];
  while (pending.length > 0) {
    const file = pending.pop();
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.[cm]?[jt]sx?$/u.test(file)) continue;
    for (const { specifier, kind } of importsOf(file, readFileSync(file, "utf8"))) {
      if (kind === "type") continue;
      const targets = localImportTargets(file, specifier, {});
      if (targets.length === 0) continue;
      const target = targets.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
      if (target === undefined)
        throw new Error(`Cannot fingerprint the sandbox build: ${file} imports ${specifier}`);
      pending.push(target);
    }
  }
  files.delete(root);
  return [root, ...[...files].sort()];
}

/** Git tree hashes of on-disk inputs. An isolated index leaves the person's staged work alone. */
function workingTree(paths) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-tree-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const git = (...args) => execFileSync("git", args, { encoding: "utf8", env }).trim();
    git("read-tree", "HEAD");
    git("add", "--all", "--", ...paths);
    const tree = git("write-tree");
    return Object.fromEntries(paths.map((path) => [path, git("rev-parse", `${tree}:${path}`)]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A release tag covers runtime source edges and the inputs supplied outside the module graph. */
export function sandboxReleaseTag(name, pinImage, environment = process.env.CLOUDFLARE_ENV) {
  const { main } = unstable_readConfig({ config: CONFIG, env: environment || undefined });
  if (main === undefined) throw new Error(`${CONFIG} does not name a sandbox Worker entry point`);
  const paths = [
    ...runtimeInputs(relative(process.cwd(), main)),
    CONFIG,
    ...runtimeInputs(SANDBOX_BUILD_CONFIG),
    "pnpm-lock.yaml",
    ...(pinImage ? [] : ["browser"]),
  ];
  const inputs = workingTree([...new Set(paths)]);
  inputs["pnpm-lock.yaml"] = execFileSync(
    "git",
    ["hash-object", "--path=pnpm-lock.yaml", "--stdin"],
    {
      input: sandboxLockfile(readFileSync("pnpm-lock.yaml", "utf8")),
      encoding: "utf8",
    },
  ).trim();
  if (pinImage)
    inputs.browser = execFileSync("git", ["rev-parse", "HEAD:browser"], {
      encoding: "utf8",
    }).trim();

  const digest = createHash("sha256");
  digest.update(`${name}\0`);
  for (const [path, hash] of Object.entries(inputs)) digest.update(`${path}\0${hash}\0`);
  return digest.digest("hex").slice(0, 12);
}
