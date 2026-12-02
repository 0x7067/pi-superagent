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
// The release tag describes the built Worker, assets and container image inputs.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSandboxBuild, SANDBOX_BUILD_CONFIG, sandboxReleaseTag } from "./sandbox-release.mjs";

const WRANGLER = resolve("node_modules/.bin/wrangler");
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

run(resolve("node_modules/.bin/vite"), ["build", "-c", SANDBOX_BUILD_CONFIG], true, process.env);

const build = readSandboxBuild();
const { configPath, config } = build;
const { name } = config;
const tag = await sandboxReleaseTag(build, pin);

// The build has already selected the environment. An explicit empty --env also blocks a Wrangler dotenv override.
const target = ["-c", configPath, "--env=", "--name", name];
function liveSandbox() {
  try {
    // The pinned Wrangler patch reports absence separately from failure, and reads the container pages in the
    // same authenticated target as the deployment.
    const result = JSON.parse(
      run(WRANGLER, ["deployments", "status", "--pi-sandbox-status", ...target]),
    );
    if (!Array.isArray(result?.versions) || !Array.isArray(result.applications)) {
      throw new Error("Invalid sandbox status");
    }
    return result;
  } catch (cause) {
    throw new Error(`Could not read the live state of ${name}; refusing to deploy`, { cause });
  }
}
const { versions: tags, applications } = liveSandbox();
// A container application exists only once its class does. The later run retries a missing one after transfer.
const listed = new Set(applications);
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
    ["deploy", ...target, "--tag", deployTag, "--message", `sandboxes ${deployTag}`],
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
