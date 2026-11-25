#!/usr/bin/env node
// Runs pi-superagent on one machine of your own, without a Cloudflare account (docs/operations.md, "Self-host").
//
//   node scripts/selfhost.mjs build   builds the web app for PUBLIC_URL, then both Workers
//   node scripts/selfhost.mjs start   seeds the computer's runtimes once, then serves both Workers with all state on disk
//
// Settings are read from `.dev.vars` (SELFHOST_ENV names another file), with the environment winning: the secrets of
// `.dev.vars.example`, and
//   PUBLIC_URL  the origin people and webhooks reach, such as https://agent.example.com (required)
//   STATE_DIR   where every Durable Object, bucket and the browser's profile live (default ~/.local/share/pi-superagent)
//   PORT        the loopback port the reverse proxy forwards to (default 8787)
// Any of the Workers' vars (GITHUB_REPO, ACCESS_TEAM_DOMAIN, ...) set there overrides this script's defaults below.
import { spawnSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";

const root = resolve(import.meta.dirname, "..");
const AGENT_CONFIG = join(root, "dist/pi_superagent/wrangler.json");
const SANDBOXES_CONFIG = join(root, "dist-sandboxes/pi_superagent_sandboxes/wrangler.json");
const wrangler = join(root, "node_modules/.bin/wrangler");
// The computer's runtimes beyond those Nimbus bundles (Node, npm and Bun): production's bucket holds the same ones.
const RUNTIMES = [
  "@nimbus-sh/runtime-cpython",
  "@nimbus-sh/runtime-clang",
  "@nimbus-sh/runtime-ruby",
];
const RUNTIME_BUCKET = "nimbus-runtime-cache-public";
// Production's deployment-specific vars, emptied: no Cloudflare Access, no repository of this deployment's own, no
// email. Each one set in the settings file wins.
const DEFAULTS = { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", GITHUB_REPO: "", EMAIL_DOMAIN: "" };
// No usage reports to Cloudflare, and no fetch of workers.cloudflare.com/cf.json.
const QUIET = { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };

const fail = (message) => {
  console.error(`selfhost: ${message}`);
  process.exit(1);
};

const envFile = resolve(root, process.env.SELFHOST_ENV ?? ".dev.vars");
const settings = () => {
  if (!existsSync(envFile))
    fail(`${envFile} is missing: copy .dev.vars.example there and fill it in.`);
  const file = parseEnv(readFileSync(envFile, "utf8"));
  const pick = (key, fallback) => process.env[key] || file[key] || fallback;
  const given = pick("PUBLIC_URL");
  if (!given)
    fail(
      `PUBLIC_URL is not set in ${envFile}: name the origin people reach, e.g. https://agent.example.com`,
    );
  let url;
  try {
    url = new URL(given);
  } catch {
    fail(`PUBLIC_URL ${JSON.stringify(given)} is not a URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash)
    fail(`PUBLIC_URL must be an http(s) origin without a path, e.g. https://agent.example.com`);
  return {
    file,
    url,
    state: resolve(pick("STATE_DIR", join(homedir(), ".local/share/pi-superagent"))),
    port: pick("PORT", "8787"),
  };
};

const run = (command, args, env = {}) => {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status}`);
};

function build() {
  const { url } = settings();
  // The web app may reach only the origin it is built for (Exact compiles it into the app's network grants).
  run("node", ["scripts/exact-build.mjs", "build"], { AGENT_URL: url.origin });
  run("pnpm", ["exec", "vite", "build", "-c", "vite.sandboxes.config.ts"]);
  run("pnpm", ["exec", "vite", "build"]);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/**
 * Puts the runtimes' files, their manifests and a catalog naming them into the local runtime bucket, as
 * `pnpm nimbus:runtimes` does for production's, and answers the catalog's pin. The catalog is built
 * deterministically from the installed packages, so a pin already seeded is skipped, and a new package version seeds
 * a new catalog beside the old.
 */
function seed(state) {
  const require = createRequire(join(root, "package.json"));
  const runtimes = {};
  const uploads = [];
  for (const pkg of RUNTIMES) {
    const manifestPath = require.resolve(`${pkg}/manifest.json`);
    const bytes = readFileSync(manifestPath);
    const { name, version, license, files } = JSON.parse(bytes.toString("utf8"));
    const manifest = `manifests/${name}-${version}.json`;
    for (const { content } of files) uploads.push([content, join(dirname(manifestPath), content)]);
    uploads.push([manifest, manifestPath, "application/json"]);
    runtimes[name] = {
      default: version,
      versions: {
        [version]: {
          manifest,
          manifest_sha256: sha256(bytes),
          license,
          size_bytes: files.reduce((total, file) => total + file.size, 0),
        },
      },
    };
  }
  const catalog = JSON.stringify({ version: 1, runtimes });
  const pin = sha256(catalog);
  const own = join(state, "selfhost");
  const seeded = join(own, `runtimes-${pin}`);
  if (existsSync(seeded)) return pin;
  console.error(`selfhost: seeding the computer's runtimes (${RUNTIMES.join(", ")})`);
  mkdirSync(own, { recursive: true });
  const catalogFile = join(own, "catalog.json");
  writeFileSync(catalogFile, catalog);
  // The catalog goes last: a seed cut short leaves no catalog naming files that are not there.
  uploads.push([`catalog/sha256/${pin}.json`, catalogFile, "application/json"]);
  for (const [key, file, type] of uploads)
    run(wrangler, [
      "r2",
      "object",
      "put",
      `${RUNTIME_BUCKET}/${key}`,
      "--file",
      file,
      "--local",
      "--persist-to",
      state,
      "-c",
      SANDBOXES_CONFIG,
      ...(type ? ["--content-type", type] : []),
    ]);
  writeFileSync(seeded, `${new Date().toISOString()}\n`);
  return pin;
}

/**
 * Sets the Workers' vars in their built configs: production's deployment-specific ones emptied, the operator's
 * settings over them, and the runtime catalog this machine seeded. Set here because `wrangler dev` gives `--env-file`
 * values to the first Worker only, and the catalog's pin is the second's.
 */
function setVars(file, pin) {
  const set = (config, own) => {
    const built = JSON.parse(readFileSync(config, "utf8"));
    const given = Object.fromEntries(
      Object.keys(built.vars ?? {}).flatMap((key) => (key in file ? [[key, file[key]]] : [])),
    );
    built.vars = { ...built.vars, ...own.defaults, ...given, ...own.forced };
    writeFileSync(config, JSON.stringify(built));
  };
  set(AGENT_CONFIG, { defaults: DEFAULTS });
  set(SANDBOXES_CONFIG, { forced: { NIMBUS_RUNTIME_CATALOG_SHA256: pin } });
}

function start() {
  const { file, url, state, port } = settings();
  for (const config of [AGENT_CONFIG, SANDBOXES_CONFIG])
    if (!existsSync(config)) fail(`${config} is missing: run \`pnpm selfhost:build\` first.`);
  mkdirSync(state, { recursive: true });
  setVars(file, seed(state));
  // The browser's container takes the privileges its Chrome sandbox needs only from rootless Docker (miniflare's
  // containerPrivilegesAllowed): this user's rootless daemon, when it runs one and DOCKER_HOST names none.
  const rootless = `/run/user/${process.getuid?.()}/docker.sock`;
  const docker =
    !process.env.DOCKER_HOST && existsSync(rootless) ? { DOCKER_HOST: `unix://${rootless}` } : {};
  const args = [
    "dev",
    // The agent first: the first Worker takes the HTTP traffic.
    "-c",
    AGENT_CONFIG,
    "-c",
    SANDBOXES_CONFIG,
    // Every binding on this machine: Workers AI (voice transcription) has no local form and stays off.
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    port,
    // The Workers see the public origin, not the proxy's loopback hop, so origin checks and the links they make hold.
    "--local-upstream",
    url.host,
    "--upstream-protocol",
    url.protocol.slice(0, -1),
    "--persist-to",
    state,
    "--env-file",
    envFile,
    "--show-interactive-dev-session=false",
    "--log-level",
    "info",
  ];
  const child = spawn(wrangler, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...QUIET, ...docker },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

const command = process.argv[2];
if (command === "build") build();
else if (command === "start") start();
else fail("usage: node scripts/selfhost.mjs build|start");
