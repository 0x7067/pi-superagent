// Points the built deploy config at a sandbox image in Cloudflare's registry, building and pushing it only when
// sandbox/ changed. Run after `vite build`, before `wrangler deploy`.
//
// The image is tagged with the git tree hash of sandbox/, so the same directory always maps to the same tag: a deploy
// that leaves sandbox/ alone reuses the pushed image instead of rebuilding and re-pushing several gigabytes. wrangler.jsonc
// keeps the Dockerfile, which `pnpm dev` and hand deploys build as before.
//
// Needs CLOUDFLARE_ACCOUNT_ID and Cloudflare credentials; Docker only when the image has to be built.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
if (pushed) {
  console.log(`Sandbox image ${REPOSITORY}:${tag} is already in the registry`);
} else {
  console.log(`Building and pushing sandbox image ${REPOSITORY}:${tag}`);
  execFileSync(WRANGLER, ["containers", "build", "sandbox", "-t", `${REPOSITORY}:${tag}`, "-p"], {
    stdio: "inherit",
  });
}

// The digest, read from the registry with short-lived pull credentials in a throwaway Docker config.
const credentials = JSON.parse(
  wrangler("containers", "registries", "credentials", REGISTRY, "--pull", "--json"),
);
const dockerConfig = mkdtempSync(join(tmpdir(), "sandbox-image-"));
let digest;
try {
  const env = { ...process.env, DOCKER_CONFIG: dockerConfig };
  run("docker", ["login", REGISTRY, "-u", credentials.username, "--password-stdin"], {
    env,
    input: credentials.password,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Read from the plain description, whose `Digest:` line every Buildx prints: the Buildx Ubuntu packages ignores
  // `--format` for an image with one manifest.
  const described = run("docker", ["buildx", "imagetools", "inspect", reference], { env });
  digest = /^Digest:\s+(sha256:[0-9a-f]{64})$/m.exec(described)?.[1];
  if (digest === undefined) throw new Error(`No digest for ${reference} in:\n${described}`);
} finally {
  rmSync(dockerConfig, { recursive: true, force: true });
}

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
