#!/usr/bin/env node
// Runs pi-superagent on one machine of your own, without a Cloudflare account (docs/operations.md, "Self-host").
//
//   node scripts/selfhost.mjs build            builds the web app for PUBLIC_URL, then both Workers
//   node scripts/selfhost.mjs start            seeds the computer's runtimes once, then serves the Workers with all
//                                              state on disk, and receives mail for EMAIL_DOMAIN when it is set
//   node scripts/selfhost.mjs edge             writes and starts what stands in for Cloudflare's edge: TLS, sign-in
//                                              and voice transcription (selfhost/compose.yml)
//   node scripts/selfhost.mjs person <email> [--remove]
//                                              lets a person sign in, with a password read from the terminal or stdin
//   node scripts/selfhost.mjs upgrade [ref]    builds a commit (origin/main by default) beside the running one, serves
//                                              it, and goes back to the one before when it does not answer as itself
//
// Settings are read from SELFHOST_HOME/selfhost.env when it exists, else from `.dev.vars` (SELFHOST_ENV names another
// file). This script's own may also come from the environment, which wins:
//   PUBLIC_URL     the origin people and webhooks reach, such as https://agent.example.com (required)
//   STATE_DIR      where every Durable Object, bucket and the browser's profile live (default SELFHOST_HOME/state)
//   PORT           the loopback port the reverse proxy forwards to (default 8787)
//   SMTP_PORT      where mail for EMAIL_DOMAIN is received (default 25)
// The Workers' secrets and vars come from the file alone, as wrangler hands them over: the secrets of
// `.dev.vars.example`, EMAIL_DOMAIN (the domain whose mail reaches the workspaces), and any var (GITHUB_REPO,
// MAIN_MODEL, ...), which overrides this script's defaults below.
// SELFHOST_HOME (default ~/pi-superagent) holds the clone `repo`, the built `releases`, the served `current`, and `edge`.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";

const root = resolve(import.meta.dirname, "..");
const AGENT_CONFIG = join(root, "dist/pi_superagent/wrangler.json");
const SANDBOXES_CONFIG = join(root, "dist-sandboxes/pi_superagent_sandboxes/wrangler.json");
const AI_CONFIG = join(root, "selfhost/ai.jsonc");
const wrangler = join(root, "node_modules/.bin/wrangler");
// The computer's runtimes beyond those Nimbus bundles (Node, npm and Bun): production's bucket holds the same ones.
const RUNTIMES = [
  "@nimbus-sh/runtime-cpython",
  "@nimbus-sh/runtime-clang",
  "@nimbus-sh/runtime-ruby",
];
const RUNTIME_BUCKET = "nimbus-runtime-cache-public";
// Dex's client for oauth2-proxy (selfhost/compose.yml): the audience of the ID tokens the agent accepts.
const CLIENT_ID = "pi-superagent";
// No usage reports to Cloudflare, and no fetch of workers.cloudflare.com/cf.json.
const QUIET = { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };
// How long a new release has to answer as itself, the browser's image build on its first start included.
const HEALTHY_WITHIN_MS = 15 * 60_000;

const say = (message) => console.error(`selfhost: ${message}`);
const fail = (message) => {
  say(message);
  process.exit(1);
};

const home = resolve(process.env.SELFHOST_HOME ?? join(homedir(), "pi-superagent"));
const envFile = process.env.SELFHOST_ENV
  ? resolve(process.env.SELFHOST_ENV)
  : existsSync(join(home, "selfhost.env"))
    ? join(home, "selfhost.env")
    : join(root, ".dev.vars");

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
    pick,
    url,
    state: resolve(pick("STATE_DIR", join(home, "state"))),
    port: pick("PORT", "8787"),
  };
};

const run = (command, args, { cwd = root, env = {}, input } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    stdio: input === undefined ? "inherit" : ["pipe", "pipe", "inherit"],
    input,
    encoding: input === undefined ? undefined : "utf8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status}`);
  return result.stdout;
};
const git = (args, cwd = root) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
};

// The browser's container takes the privileges its Chrome sandbox needs only from rootless Docker (miniflare's
// containerPrivilegesAllowed): this user's rootless daemon, when it runs one and DOCKER_HOST names none.
const dockerEnv = () => {
  const rootless = `/run/user/${process.getuid?.()}/docker.sock`;
  return !process.env.DOCKER_HOST && existsSync(rootless)
    ? { DOCKER_HOST: `unix://${rootless}` }
    : {};
};

function build() {
  const { url } = settings();
  // The web app may reach only the origin it is built for (Exact compiles it into the app's network grants).
  run("node", ["scripts/exact-build.mjs", "build"], { env: { AGENT_URL: url.origin } });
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
  say(`seeding the computer's runtimes (${RUNTIMES.join(", ")})`);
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
 * Fits the built configs to this machine, as production's platform would fill them in: sign-in by the edge's Dex in
 * place of Cloudflare Access, Workers AI by selfhost/ai.mjs, the version's tag by the commit served, and the runtime
 * catalog this machine seeded. The operator's settings win over every var. Set here because `wrangler dev` gives
 * `--env-file` values to the first Worker only, and the catalog's pin is the second's.
 */
function fitConfigs({ file, url }, pin) {
  const set = (config, change) => {
    const built = JSON.parse(readFileSync(config, "utf8"));
    change(built);
    const given = Object.fromEntries(
      Object.keys(built.vars ?? {}).flatMap((key) => (key in file ? [[key, file[key]]] : [])),
    );
    built.vars = { ...built.vars, ...given };
    writeFileSync(config, JSON.stringify(built));
  };
  const commit = git(["rev-parse", "HEAD"]) ?? "";
  set(AGENT_CONFIG, (built) => {
    built.vars = {
      ...built.vars,
      // Dex's ID tokens, which oauth2-proxy hands on, are checked as Access's are: the issuer Dex names and its keys.
      ACCESS_TEAM_DOMAIN: url.protocol === "https:" ? `${url.host}/dex` : "",
      ACCESS_AUD: CLIENT_ID,
      // No repository of this deployment's own, and no mail, unless the settings name them.
      GITHUB_REPO: "",
      EMAIL_DOMAIN: "",
      // What the version_metadata binding answers in production, the deploy tagging it with the commit.
      VERSION: { id: commit || randomUUID(), tag: commit, timestamp: new Date().toISOString() },
    };
    delete built.version_metadata;
    delete built.ai;
    built.services = [
      ...(built.services ?? []).filter(({ binding }) => binding !== "AI"),
      { binding: "AI", service: "pi_superagent_selfhost_ai" },
    ];
  });
  set(SANDBOXES_CONFIG, (built) => {
    built.vars = { ...built.vars, NIMBUS_RUNTIME_CATALOG_SHA256: pin };
  });
}

function start() {
  const config = settings();
  const { file, pick, url, state, port } = config;
  for (const built of [AGENT_CONFIG, SANDBOXES_CONFIG])
    if (!existsSync(built))
      fail(`${built} is missing: run \`node scripts/selfhost.mjs build\` first.`);
  mkdirSync(state, { recursive: true });
  fitConfigs(config, seed(state));
  const args = [
    "dev",
    // The agent first: the first Worker takes the HTTP traffic.
    "-c",
    AGENT_CONFIG,
    "-c",
    SANDBOXES_CONFIG,
    "-c",
    AI_CONFIG,
    // Every binding on this machine.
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
  const children = [
    spawn(wrangler, args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, ...QUIET, ...dockerEnv() },
    }),
  ];
  // From the file, as the agent's own EMAIL_DOMAIN is (fitConfigs), so the two never differ.
  const domain = file.EMAIL_DOMAIN ?? "";
  if (domain)
    children.push(
      spawn("node", [join(root, "selfhost/smtp.mjs")], {
        cwd: root,
        stdio: "inherit",
        env: {
          ...process.env,
          EMAIL_DOMAIN: domain,
          AGENT_PORT: port,
          SMTP_PORT: pick("SMTP_PORT", "25"),
        },
      }),
    );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => children.forEach((child) => child.kill(signal)));
  // One of them ending ends the service, so its supervisor starts it whole again.
  for (const child of children)
    child.on("exit", (code, signal) => {
      children.forEach((other) => other !== child && other.kill("SIGTERM"));
      process.exit(code ?? (signal ? 1 : 0));
    });
}

const edgeDir = join(home, "edge");
const peopleFile = join(edgeDir, "people.json");
const readJson = (path, fallback) =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
const compose = (args) =>
  run("docker", ["compose", "--project-directory", edgeDir, ...args], {
    cwd: edgeDir,
    env: dockerEnv(),
  });

/** Dex's configuration: its issuer under PUBLIC_URL, its one client oauth2-proxy, and the people it lets in. */
function writeDex(url, secrets) {
  const people = readJson(peopleFile, []);
  const dex = {
    issuer: `${url.origin}/dex`,
    storage: { type: "sqlite3", config: { file: "/var/dex/dex.db" } },
    web: { http: "0.0.0.0:5556" },
    oauth2: { skipApprovalScreen: true, passwordConnector: "local" },
    expiry: { idTokens: "24h", refreshTokens: { validIfNotUsedFor: "720h" } },
    staticClients: [
      {
        id: CLIENT_ID,
        name: "pi-superagent",
        secret: secrets.client,
        redirectURIs: [`${url.origin}/oauth2/callback`],
      },
    ],
    enablePasswordDB: true,
    staticPasswords: people.map(({ email, hash, id }) => ({
      email,
      hash,
      username: email,
      userID: id,
    })),
  };
  writeFileSync(join(edgeDir, "dex.json"), JSON.stringify(dex, null, 2), { mode: 0o600 });
}

/**
 * Writes the edge's files and starts its services: Dex, oauth2-proxy and whisper.cpp in Docker, and the Caddyfile
 * for the machine's Caddy, which serves PUBLIC_URL with a certificate of its own unless TLS_CERT and TLS_KEY name one.
 */
function edge() {
  const { url, port, pick } = settings();
  if (url.protocol !== "https:") fail("the edge serves PUBLIC_URL over TLS: make it https://");
  for (const dir of ["dex", "whisper"]) mkdirSync(join(edgeDir, dir), { recursive: true });
  const secretsFile = join(edgeDir, "secrets.json");
  const secrets = readJson(secretsFile, {
    client: randomBytes(24).toString("base64url"),
    cookie: randomBytes(16).toString("hex"),
  });
  writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
  cpSync(join(root, "selfhost/compose.yml"), join(edgeDir, "compose.yml"));
  const [cert, key] = [pick("TLS_CERT"), pick("TLS_KEY")];
  const fill = {
    PUBLIC_HOST: url.host,
    AGENT_PORT: port,
    TLS: cert && key ? `tls ${cert} ${key}` : "",
  };
  const caddyfile = readFileSync(join(root, "selfhost/Caddyfile"), "utf8").replace(
    /@([A-Z_]+)@/gu,
    (match, name) => fill[name] ?? match,
  );
  writeFileSync(join(edgeDir, "Caddyfile"), caddyfile);
  writeDex(url, secrets);
  writeFileSync(
    join(edgeDir, "edge.env"),
    [
      `OAUTH2_PROXY_CLIENT_ID=${CLIENT_ID}`,
      `OAUTH2_PROXY_OIDC_ISSUER_URL=${url.origin}/dex`,
      `OAUTH2_PROXY_REDIRECT_URL=${url.origin}/oauth2/callback`,
      `OAUTH2_PROXY_CLIENT_SECRET=${secrets.client}`,
      `OAUTH2_PROXY_COOKIE_SECRET=${secrets.cookie}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  compose(["up", "-d", "--remove-orphans"]);
  // A changed configuration reaches Dex only when it starts again.
  compose(["restart", "dex"]);
  const installed = "/etc/caddy/Caddyfile";
  if (!existsSync(installed) || readFileSync(installed, "utf8") !== caddyfile)
    say(
      `serve PUBLIC_URL with it: sudo cp ${join(edgeDir, "Caddyfile")} ${installed} && sudo systemctl reload caddy`,
    );
  if (readJson(peopleFile, []).length === 0)
    say("nobody can sign in yet: add a person with `node scripts/selfhost.mjs person <email>`");
}

/** A password from the terminal without echoing it, or the first line of stdin. */
async function password(email) {
  // With no output to echo to, a terminal in readline's raw mode shows nothing of what is typed.
  const lines = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
  if (process.stdin.isTTY) process.stderr.write(`Password for ${email}: `);
  let line;
  for await (line of lines) break;
  lines.close();
  if (process.stdin.isTTY) process.stderr.write("\n");
  if (!line || line.length < 12) fail("a password needs at least 12 characters");
  return line;
}

async function person(email, remove) {
  const { url } = settings();
  if (!email || !/^[^@\s]+@[^@\s]+$/u.test(email))
    fail("usage: selfhost.mjs person <email> [--remove]");
  const secrets = readJson(join(edgeDir, "secrets.json"), undefined);
  if (secrets === undefined)
    fail("there is no edge yet: run `node scripts/selfhost.mjs edge` first");
  let people = readJson(peopleFile, []).filter((one) => one.email !== email);
  if (!remove) {
    const hash = run("caddy", ["hash-password"], { input: `${await password(email)}\n` }).trim();
    people = [...people, { email, hash, id: randomUUID() }];
  }
  writeFileSync(peopleFile, JSON.stringify(people, null, 2), { mode: 0o600 });
  writeDex(url, secrets);
  compose(["restart", "dex"]);
  say(remove ? `${email} can no longer sign in` : `${email} can sign in at ${url.origin}`);
}

/** The commit the agent at `port` serves, or undefined while it does not answer. */
async function served(port, token) {
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (response?.ok !== true) return undefined;
  const body = await response.json().catch(() => ({}));
  return typeof body.version === "string" ? body.version : undefined;
}

async function answersAs(commit, port, token) {
  const until = Date.now() + HEALTHY_WITHIN_MS;
  while (Date.now() < until) {
    if ((await served(port, token)) === commit) return true;
    await new Promise((done) => setTimeout(done, 5_000));
  }
  return false;
}

/** Points `current` at a release in one step, so the service never starts from a half-switched one. */
function serve(release) {
  const current = join(home, "current");
  const next = `${current}.next`;
  rmSync(next, { force: true });
  symlinkSync(release, next);
  renameSync(next, current);
}

async function upgrade(ref = "origin/main") {
  const { pick, port } = settings();
  const token = pick("ADMIN_TOKEN");
  if (!token)
    fail(`ADMIN_TOKEN is not set in ${envFile}: the upgrade asks the agent which commit it serves`);
  const unit = process.env.SELFHOST_UNIT ?? "pi-superagent";
  const repo = join(home, "repo");
  if (!existsSync(join(repo, ".git"))) fail(`${repo} is not a clone of the repository`);
  run("git", ["fetch", "--quiet", "origin"], { cwd: repo });
  const commit = git(["rev-parse", "--verify", `${ref}^{commit}`], repo);
  if (commit === undefined) fail(`${ref} names no commit in ${repo}`);
  const release = join(home, "releases", commit);
  const current = join(home, "current");
  const previous = existsSync(current) ? realpathSync(current) : undefined;
  if (previous === release && (await served(port, token)) === commit)
    return say(`${commit.slice(0, 12)} is already served`);
  if (!existsSync(release)) {
    mkdirSync(dirname(release), { recursive: true });
    run("git", ["worktree", "add", "--detach", release, commit], { cwd: repo });
  }
  // Built beside the release being served, which keeps serving until the switch.
  say(`building ${commit.slice(0, 12)}`);
  run("pnpm", ["install", "--frozen-lockfile"], { cwd: release });
  run("node", ["scripts/selfhost.mjs", "build"], { cwd: release });
  serve(release);
  run("systemctl", ["--user", "restart", unit]);
  say(`serving ${commit.slice(0, 12)}; waiting for it to answer as itself`);
  if (await answersAs(commit, port, token)) {
    // The release served and the one before it stay, to go back to.
    const keep = new Set([release, previous]);
    for (const name of readdirSync(dirname(release))) {
      const old = join(dirname(release), name);
      if (!keep.has(old)) run("git", ["worktree", "remove", "--force", old], { cwd: repo });
    }
    return say(`${commit.slice(0, 12)} is served`);
  }
  if (previous === undefined)
    fail(`${commit.slice(0, 12)} did not answer, and there is no release to go back to`);
  say(
    `${commit.slice(0, 12)} did not answer as itself: going back to ${basename(previous).slice(0, 12)}`,
  );
  serve(previous);
  run("systemctl", ["--user", "restart", unit]);
  const back = await answersAs(basename(previous), port, token);
  fail(
    back
      ? `${commit.slice(0, 12)} failed and ${basename(previous).slice(0, 12)} is served again (journalctl --user -u ${unit})`
      : `${commit.slice(0, 12)} failed, and ${basename(previous).slice(0, 12)} does not answer either (journalctl --user -u ${unit})`,
  );
}

const [command, ...rest] = process.argv.slice(2);
if (command === "build") build();
else if (command === "start") start();
else if (command === "edge") edge();
else if (command === "person") await person(rest[0], rest.includes("--remove"));
else if (command === "upgrade") await upgrade(rest[0]);
else fail("usage: node scripts/selfhost.mjs build|start|edge|person|upgrade");
