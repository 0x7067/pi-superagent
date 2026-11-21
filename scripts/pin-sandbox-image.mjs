// Points the built deploy config of the sandbox Worker at its container images in Cloudflare's registry, building and
// pushing each only when its directory changed. Run after `vite build -c vite.sandboxes.config.ts`, before its deploy
// (scripts/deploy-sandboxes.mjs --pin does both).
//   node scripts/pin-sandbox-image.mjs           push the images that are missing, then pin them
//   node scripts/pin-sandbox-image.mjs --check   print whether every image is in the registry (true or false)
//   node scripts/pin-sandbox-image.mjs --push    push the images that are missing, and pin nothing
//
// Each image is tagged with the git tree hash of its directory, so the same directory always maps to the same tag: a
// deploy that leaves it alone reuses the pushed image instead of rebuilding and re-pushing gigabytes.
// wrangler.sandboxes.jsonc keeps the Dockerfiles, which `pnpm dev` and hand deploys build as before. The browser image
// links x264 (GPL): Cloudflare's private registry is the only place it goes.
//
// Needs CLOUDFLARE_ACCOUNT_ID and Cloudflare credentials; Docker only to build an image, so the deploy workflow builds
// on a machine with Docker and deploys anywhere.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The images, by their key in the containers' `images`: the directory each is built from, and its repository. */
const IMAGES = [
  { key: "sandbox", dir: "sandbox", repository: "pi-superagent-sandbox" },
  { key: "browser", dir: "browser", repository: "pi-superagent-browser" },
];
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

const images = IMAGES.map((image) => ({
  ...image,
  tag: run("git", ["rev-parse", `HEAD:${image.dir}`]),
}));
const pushed = (image) =>
  JSON.parse(wrangler("containers", "images", "list", "--json", "--filter", image.repository)).some(
    (listed) => listed.name === image.repository && listed.tags.includes(image.tag),
  );
const mode = process.argv[2];
if (mode === "--check") {
  console.log(images.every(pushed) ? "true" : "false");
  process.exit(0);
}
for (const image of images) {
  if (pushed(image)) {
    console.log(`Image ${image.repository}:${image.tag} is already in the registry`);
    continue;
  }
  console.log(`Building and pushing image ${image.repository}:${image.tag}`);
  execFileSync(
    WRANGLER,
    ["containers", "build", image.dir, "-t", `${image.repository}:${image.tag}`, "-p"],
    { stdio: "inherit" },
  );
}
if (mode === "--push") process.exit(0);

// Each digest, read from the registry's manifest with short-lived pull credentials: the digest Docker names it by.
const credentials = JSON.parse(
  wrangler("containers", "registries", "credentials", REGISTRY, "--pull", "--json"),
);
async function digestOf({ repository, tag }) {
  const manifest = await fetch(`https://${REGISTRY}/v2/${account}/${repository}/manifests/${tag}`, {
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
    throw new Error(
      `No digest for ${REGISTRY}/${account}/${repository}:${tag}: the registry answered ${manifest.status}`,
    );
  return `${REGISTRY}/${account}/${repository}@${digest}`;
}

// vite build writes the deploy config and points wrangler at it through .wrangler/deploy/config.json.
const redirect = resolve(".wrangler/deploy/config.json");
const configPath = resolve(
  dirname(redirect),
  JSON.parse(readFileSync(redirect, "utf8")).configPath,
);
const config = JSON.parse(readFileSync(configPath, "utf8"));
for (const image of images) {
  const reference = await digestOf(image);
  let pinned = 0;
  for (const container of config.containers ?? []) {
    if (container.images?.[image.key]) {
      container.images[image.key] = { image: reference };
      pinned += 1;
    }
  }
  if (pinned === 0) throw new Error(`${configPath} has no container image named ${image.key}`);
  console.log(`Deploying with ${image.key} image ${reference}`);
}
writeFileSync(configPath, JSON.stringify(config));
