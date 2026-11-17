// Deploys the sandbox Worker (wrangler.sandboxes.jsonc) when what it would ship differs from what is live, so a deploy
// of the agent, which runs this first, leaves the sandboxes and the builds and pushes they run alone otherwise.
// Usage: node scripts/deploy-sandboxes.mjs [--pin] [--dry-run]
//   --pin       point the build at the sandbox image in Cloudflare's registry (scripts/pin-sandbox-image.mjs), as the
//               deploy workflow does; without it wrangler builds sandbox/Dockerfile itself, which needs Docker.
//   --dry-run   build and compare, and say whether it would deploy, without deploying.
// CLOUDFLARE_ENV=verify deploys the verification copy's sandboxes (pi-superagent-sandboxes-verify).
//
// The version is tagged with a digest of the built Worker, its configuration, Nimbus's assets and the sandbox
// image's directory: the same inputs give the same digest, so a live version with that tag is already this build.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const WRANGLER = resolve("node_modules/.bin/wrangler");
const OUT = resolve("dist-sandboxes");
const pin = process.argv.includes("--pin");
const dryRun = process.argv.includes("--dry-run");

const run = (command, args, inherit = false) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "inherit"],
  })?.trim();

run(resolve("node_modules/.bin/vite"), ["build", "-c", "vite.sandboxes.config.ts"], true);

const workerDir = readdirSync(OUT).find((name) => name !== "client");
if (workerDir === undefined) throw new Error(`${OUT} holds no built Worker`);
const configPath = join(OUT, workerDir, "wrangler.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));

/** Every file under `dir`, as paths relative to it, in a fixed order. */
const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();

const digest = createHash("sha256");
// The built config, without the paths of the machine that built it.
const { configPath: _config, userConfigPath: _user, ...shipped } = config;
digest.update(JSON.stringify(shipped));
for (const dir of [join(OUT, workerDir), join(OUT, "client")]) {
  for (const file of files(dir)) {
    // Source maps name each source by its path from the checkout, which differs from machine to machine.
    if (file === "wrangler.json" || file.endsWith(".map")) continue;
    digest.update(`${relative(OUT, join(dir, file))}\0`);
    digest.update(readFileSync(join(dir, file)));
  }
}
// The image: pinned, the registry's image of the committed sandbox/ (pin-sandbox-image.mjs tags it by HEAD:sandbox);
// otherwise wrangler builds sandbox/ as it is on disk, uncommitted edits included.
digest.update(pin ? run("git", ["rev-parse", "HEAD:sandbox"]) : workingTree("sandbox"));
const tag = digest.digest("hex").slice(0, 12);

/**
 * The git tree hash of `path` as it is on disk, ignored files left out as git leaves them: written through an index
 * of its own, so the repository's index stays as it is. Equal to `HEAD:<path>` when the tree is clean.
 */
function workingTree(path) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-tree-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const git = (...args) =>
      execFileSync("git", args, {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "inherit"],
      }).trim();
    git("read-tree", "HEAD");
    git("add", "--all", "--", path);
    return git("rev-parse", `${git("write-tree")}:${path}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const name = config.name;
/** The versions the Worker serves; none before its first deploy, when wrangler finds no such Worker. */
const liveVersions = () => {
  try {
    return JSON.parse(run(WRANGLER, ["deployments", "status", "--json", "--name", name])).versions;
  } catch {
    return [];
  }
};
const live = liveVersions();
const tags = (live ?? []).map(({ version_id, percentage }) => ({
  percentage,
  tag:
    JSON.parse(run(WRANGLER, ["versions", "view", version_id, "--name", name, "--json"]))
      .annotations?.["workers/tag"] ?? "",
}));
if (tags.length === 1 && tags[0].tag === tag) {
  console.log(`${name} already serves ${tag}: nothing to deploy`);
  process.exit(0);
}
console.log(
  `${name} serves ${tags.map(({ tag: live, percentage }) => `${live || "untagged"} (${percentage}%)`).join(", ") || "nothing"}; ${dryRun ? "would deploy" : "deploying"} ${tag}`,
);

if (dryRun) process.exit(0);
if (pin) run("node", [resolve("scripts/pin-sandbox-image.mjs")], true);
run(WRANGLER, ["deploy", "-c", configPath, "--tag", tag, "--message", `sandboxes ${tag}`], true);
