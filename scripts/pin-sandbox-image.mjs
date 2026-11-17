// Points the built deploy config of the sandbox Worker at a sandbox image in Cloudflare's registry, building and
// pushing it only when sandbox/ changed. Run after `vite build -c vite.sandboxes.config.ts`, before its deploy
// (scripts/deploy-sandboxes.mjs --pin does both).
//   node scripts/pin-sandbox-image.mjs           push the image when it is missing, then pin it
//   node scripts/pin-sandbox-image.mjs --check   print whether the image is in the registry (true or false)
//   node scripts/pin-sandbox-image.mjs --push    push the image when it is missing, and pin nothing
//
// The image is tagged with the git tree hash of sandbox/, so the same directory always maps to the same tag: a deploy
// that leaves sandbox/ alone reuses the pushed image instead of rebuilding and re-pushing several gigabytes.
// wrangler.sandboxes.jsonc keeps the Dockerfile, which `pnpm dev` and hand deploys build as before.
//
// Needs CLOUDFLARE_ACCOUNT_ID and Cloudflare credentials; Docker only to build the image, so the deploy workflow builds
// on a machine with Docker and deploys anywhere.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const REPOSITORY = "pi-superagent-sandbox";
const REGISTRY = "registry.cloudflare.com";

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!account) throw new Error("CLOUDFLARE_ACCOUNT_ID is not set");

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    ...options,
  }).trim();
const WRANGLER = resolve("node_modules/.bin/wrangler");
const wrangler = (...args) => run(WRANGLER, args);

const tag = run("git", ["rev-parse", "HEAD:sandbox"]);
const reference = `${REGISTRY}/${account}/${REPOSITORY}:${tag}`;

const images = JSON.parse(
  wrangler("containers", "images", "list", "--json", "--filter", REPOSITORY),
);
const pushed = images.some((image) => image.name === REPOSITORY && image.tags.includes(tag));
const mode = process.argv[2];
if (mode === "--check") {
  console.log(pushed ? "true" : "false");
  process.exit(0);
}
if (pushed) {
  console.log(`Sandbox image ${REPOSITORY}:${tag} is already in the registry`);
} else {
  console.log(`Building and pushing sandbox image ${REPOSITORY}:${tag}`);
  execFileSync(WRANGLER, ["containers", "build", "sandbox", "-t", `${REPOSITORY}:${tag}`, "-p"], {
    stdio: "inherit",
  });
}
if (mode === "--push") process.exit(0);

// The digest, read from the registry's manifest with short-lived pull credentials: the digest Docker names it by.
const credentials = JSON.parse(
  wrangler("containers", "registries", "credentials", REGISTRY, "--pull", "--json"),
);
const manifest = await fetch(`https://${REGISTRY}/v2/${account}/${REPOSITORY}/manifests/${tag}`, {
  method: "HEAD",
  headers: {
    Accept: [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
    ].join(", "),
    Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`,
  },
  signal: AbortSignal.timeout(30_000),
});
const digest = manifest.headers.get("docker-content-digest");
if (manifest.status !== 200 || !/^sha256:[0-9a-f]{64}$/.test(digest ?? ""))
  throw new Error(`No digest for ${reference}: the registry answered ${manifest.status}`);

// vite build writes the deploy config and points wrangler at it through .wrangler/deploy/config.json.
const redirect = resolve(".wrangler/deploy/config.json");
const configPath = resolve(
  dirname(redirect),
  JSON.parse(readFileSync(redirect, "utf8")).configPath,
);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const image = `${REGISTRY}/${account}/${REPOSITORY}@${digest}`;
let pinned = 0;
for (const container of config.containers ?? []) {
  if (container.images?.sandbox) {
    container.images.sandbox = { image };
    pinned += 1;
  }
}
if (pinned === 0) throw new Error(`${configPath} has no container image named sandbox`);
writeFileSync(configPath, JSON.stringify(config));
console.log(`Deploying with sandbox image ${image}`);
