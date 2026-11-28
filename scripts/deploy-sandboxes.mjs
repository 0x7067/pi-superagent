// Deploys the sandbox Worker (wrangler.sandboxes.jsonc) when what it would ship differs from what is live, so a deploy
// of the agent, which runs this first, leaves the sandboxes and the builds and pushes they run alone otherwise.
// Usage: node scripts/deploy-sandboxes.mjs [--pin] [--dry-run]
// Run it before the agent's deploy and again after it: the second run does nothing unless the first could not finish
// (a container application that waited for its class to arrive from the agent).
//   --pin       point the build at the browser image in Cloudflare's registry (scripts/pin-sandbox-image.mjs), as the
//               deploy workflow does; without it wrangler builds browser/Dockerfile itself, which needs Docker.
//   --dry-run   build and compare, and say whether it would deploy, without deploying.
// CLOUDFLARE_ENV=verify deploys the verification copy's sandboxes (pi-superagent-sandboxes-verify).
//
// The version is tagged with a digest of what the build reads: the same inputs give the same digest, so a live
// version with that tag is already this build.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sandboxLockfile } from "./sandbox-lockfile.mjs";

const WRANGLER = resolve("node_modules/.bin/wrangler");
const OUT = resolve("dist-sandboxes");
const pin = process.argv.includes("--pin");
const preview = process.argv.includes("--dry-run");

// The built config already is the chosen environment's: wrangler, given CLOUDFLARE_ENV again, would name the Worker
// after it twice (pi-superagent-sandboxes-verify-verify). Only the build reads it.
const { CLOUDFLARE_ENV: _environment, ...resolvedEnv } = process.env;
const run = (command, args, inherit = false, env = resolvedEnv) =>
  execFileSync(command, args, {
    encoding: "utf8",
    env,
    stdio: inherit ? "inherit" : ["ignore", "pipe", "inherit"],
  })?.trim();

run(
  resolve("node_modules/.bin/vite"),
  ["build", "-c", "vite.sandboxes.config.ts"],
  true,
  process.env,
);

const workerDir = readdirSync(OUT).find((name) => name !== "client");
if (workerDir === undefined) throw new Error(`${OUT} holds no built Worker`);
const configPath = join(OUT, workerDir, "wrangler.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const name = config.name;

// What the build reads, as git tree hashes of the files on disk: the sandbox Worker's code and configuration, the
// dependency lockfile (Nimbus's code and assets come from it) and the browser image's directory. The built output cannot be
// the digest: its comments and chunk names carry paths from the checkout, which differ from machine to machine.
const inputs = workingTree([
  "src/sandboxes.ts",
  // Agent-side adapters are not shipped by this Worker.
  ...readdirSync("src/sandbox")
    .filter((name) => name !== "env.ts" && name !== "nimbus.ts")
    .map((name) => `src/sandbox/${name}`),
  "wrangler.sandboxes.jsonc",
  "vite.sandboxes.config.ts",
  "scripts/nimbus-runtime-catalog.mjs",
  "pnpm-lock.yaml",
  "browser",
]);
// Hash the same Git blob as before after removing the metadata for the dev inspector patch.
inputs["pnpm-lock.yaml"] = execFileSync(
  "git",
  ["hash-object", "--path=pnpm-lock.yaml", "--stdin"],
  {
    input: sandboxLockfile(readFileSync("pnpm-lock.yaml", "utf8")),
    encoding: "utf8",
  },
).trim();
const digest = createHash("sha256");
digest.update(`${name}\0`);
for (const [path, hash] of Object.entries(inputs)) {
  // Pinned, an image is the registry's image of its committed directory (pin-sandbox-image.mjs tags it by
  // HEAD:<dir>); otherwise wrangler builds the directory as it is on disk, uncommitted edits included.
  const image = path === "browser";
  digest.update(`${path}\0${image && pin ? run("git", ["rev-parse", `HEAD:${path}`]) : hash}\0`);
}
const tag = digest.digest("hex").slice(0, 12);

/**
 * The git hash of each path as it is on disk, ignored files left out as git leaves them: written through an index of
 * its own, so the repository's index stays as it is. Equal to `HEAD:<path>` when the tree is clean.
 */
function workingTree(paths) {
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
    git("add", "--all", "--", ...paths);
    const tree = git("write-tree");
    return Object.fromEntries(paths.map((path) => [path, git("rev-parse", `${tree}:${path}`)]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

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
// A container application exists only once its class does: the deploy that took a class over from the agent could
// not create it, and a later run that finds it missing deploys again.
// Wrangler's JSON listing drops the continuation token. Follow the API pages directly instead.
const credentials = JSON.parse(run(WRANGLER, ["auth", "token", "--json"]));
const headers =
  credentials.type === "api_key"
    ? { "X-Auth-Key": credentials.key, "X-Auth-Email": credentials.email }
    : { Authorization: `Bearer ${credentials.token}` };
const account =
  process.env.CLOUDFLARE_ACCOUNT_ID ??
  config.account_id ??
  (() => {
    const accounts = JSON.parse(run(WRANGLER, ["whoami", "--json"])).accounts;
    if (accounts.length !== 1) throw new Error("Set CLOUDFLARE_ACCOUNT_ID to select the account");
    return accounts[0].id;
  })();
const listed = new Set();
let pageToken;
do {
  const url = new URL(
    `https://api.cloudflare.com/client/v4/accounts/${account}/containers/dash/applications`,
  );
  if (pageToken) url.searchParams.set("page_token", pageToken);
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Container listing failed: HTTP ${response.status}`);
  const page = await response.json();
  if (page.success === false || !Array.isArray(page.result))
    throw new Error("Invalid container listing");
  for (const application of page.result) listed.add(application.name);
  pageToken = page.result_info?.next_page_token;
} while (pageToken);
const missing = (config.containers ?? [])
  .map((container) => container.name)
  .filter((application) => !listed.has(application));
if (tags.length === 1 && tags[0].tag === tag && missing.length === 0) {
  console.log(`${name} already serves ${tag}: nothing to deploy`);
  process.exit(0);
}
console.log(
  `${name} serves ${tags.map(({ tag: live, percentage }) => `${live || "untagged"} (${percentage}%)`).join(", ") || "nothing"}${missing.length === 0 ? "" : `, without ${missing.join(", ")}`}; ${preview ? "would deploy" : "deploying"} ${tag}`,
);

if (preview) process.exit(0);
if (pin) run("node", [resolve("scripts/pin-sandbox-image.mjs")], true);
let deployTag = tag;
const deployOnce = () => {
  const result = spawnSync(
    WRANGLER,
    ["deploy", "-c", configPath, "--tag", deployTag, "--message", `sandboxes ${deployTag}`],
    { encoding: "utf8", env: resolvedEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return { status: result.status, output: result.stdout + result.stderr };
};
let deploy = deployOnce();
let transferred = false;
// A binding cannot name a class whose namespace has not arrived yet: this one deploy goes without the Worker's
// bindings to its own expecting classes, and the run after the agent's deploy brings them back.
const expecting = new Set(
  Object.entries(config.exports ?? {})
    .filter(([, entry]) => entry.state === "expecting-transfer")
    .map(([cls]) => cls),
);
if (deploy.status !== 0 && /declared in `exports` but not yet provisioned/.test(deploy.output)) {
  const built = JSON.parse(readFileSync(configPath, "utf8"));
  built.durable_objects.bindings = built.durable_objects.bindings.filter(
    (binding) => binding.script_name !== undefined || !expecting.has(binding.class_name),
  );
  writeFileSync(configPath, JSON.stringify(built));
  // Bootstrap omits self-bindings; it must never satisfy the complete configuration's digest check.
  deployTag = `${tag}-bootstrap`;
  console.log(
    `${name}: its classes have not arrived from the agent; deploying without its bindings to them`,
  );
  deploy = deployOnce();
}
// Once the agent has handed the classes over, their namespaces live on this Worker and Cloudflare refuses
// `transfer_from` for them: they deploy as ordinary classes from then on.
if (
  deploy.status !== 0 &&
  /phase_one_transfer_(after_commit_mismatch|target_class_provisioned)/.test(deploy.output)
) {
  // Read again: pinning the image rewrote the file after `config` was read.
  const built = JSON.parse(readFileSync(configPath, "utf8"));
  for (const [cls, entry] of Object.entries(built.exports ?? {})) {
    if (entry.state !== "expecting-transfer") continue;
    const { state: _state, transfer_from: _from, ...live } = entry;
    built.exports[cls] = live;
  }
  writeFileSync(configPath, JSON.stringify(built));
  console.log(`${name}: the transfer is complete; deploying its classes as its own`);
  transferred = true;
  deploy = deployOnce();
}
// A class this Worker deletes (a `deleted` entry in `exports`) cannot go while another Worker binds it, and the live
// agent does until its own deploy, which runs after this one, drops the binding. This run changes nothing; the run
// after the agent's deploy deletes the class. A Worker that still binds the class there fails that run.
const deleting = Object.entries(config.exports ?? {})
  .filter(([, entry]) => entry.state === "deleted")
  .map(([cls]) => cls);
if (
  deploy.status !== 0 &&
  deleting.length > 0 &&
  /tombstone_delete_blocked_by_external_bindings/.test(deploy.output)
) {
  const bound = new Set(
    [...deploy.output.matchAll(/Referencing scripts: (.+)/g)].flatMap(([, names]) =>
      names.split(",").map((script) => script.trim()),
    ),
  );
  // The agent is the Worker this one's SESSIONS binding names, whatever either Worker is called.
  const agent = config.durable_objects?.bindings?.find(
    (binding) => binding.name === "SESSIONS",
  )?.script_name;
  if (agent !== undefined && bound.size > 0 && [...bound].every((script) => script === agent)) {
    console.log(
      `${name}: ${agent} still binds ${deleting.join(", ")}; its deploy drops the binding: run this again after it`,
    );
    process.exit(0);
  }
}
if (deploy.status !== 0) {
  // Classes the agent has not handed over yet have no namespace, so their container application cannot be set up:
  // the version is live, and this script's run after the agent's deploy, which completes the transfer, finishes it.
  const awaiting = [...expecting];
  const containersPending = /Container application settings were not fully applied/.test(
    deploy.output,
  );
  if (!containersPending || awaiting.length === 0 || transferred) process.exit(deploy.status ?? 1);
  console.log(
    `${name} ${tag} is live; its container application and bindings wait for ${awaiting.join(", ")} to arrive from the agent: run this again after the agent's deploy`,
  );
}
