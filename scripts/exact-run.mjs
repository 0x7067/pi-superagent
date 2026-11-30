import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { appDir } from "./app-tests.mjs";
import { EXACT_BUN_VERSION } from "./exact-bun.mjs";
import { detachPackageFiles } from "./exact-file-packages.mjs";
import { withFixturePort } from "./fixture-port.mjs";

const root = resolve(import.meta.dirname, "..");
const setup = spawnSync("node", [resolve(root, "sandbox/exact-setup.mjs")], {
  cwd: root,
  stdio: ["inherit", "pipe", "inherit"],
  encoding: "utf8",
});
if (setup.error) throw setup.error;
if (setup.status !== 0) process.exit(setup.status ?? 1);

const exact = setup.stdout.trim();
process.env.PATH = [resolve(exact, ".tools/bin"), process.env.PATH ?? ""].join(delimiter);
const browsers = resolve(exact, ".tools/browsers");
if (existsSync(browsers)) process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
const sdk = (file) => import(pathToFileURL(resolve(exact, "scripts", file)).href);
// A supervised launch already selected Bun. Validate that process without spawning a replacement.
if (process.env.PI_EXACT_SUPERVISED_BUN === "1") process.env.BUN = process.execPath;
const { ensureBun } = await sdk("bun.mjs");
ensureBun(EXACT_BUN_VERSION);

async function launch() {
  let interrupted;
  const interrupt = () => {
    interrupted ??= 130;
  };
  const terminate = () => {
    interrupted ??= 143;
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const { linkCheckout, preservePaths } = await sdk("paths.mjs");
    const { physical, spelling, retargeted } = linkCheckout(appDir, undefined, exact);
    process.env.EXACT = physical;
    process.env.EXACT_FEEDBACK = "0";
    process.env.EXACT_CHECKOUT_SPELLING = spelling;
    preservePaths(appDir, spelling);
    if (retargeted) process.env.EXACT_REFRESH_FILE_DEPENDENCIES = physical;
    // The app's own packages are Exact's standard modules (`@exact/recording`, for voice notes), installed from the
    // checkout the link above names. The repository's install cannot install them: the link does not exist before this
    // runs. A package the app declares and has not installed is installed here, from app/pnpm-lock.yaml.
    const declared = Object.entries(
      JSON.parse(readFileSync(resolve(appDir, "package.json"), "utf8")).dependencies ?? {},
    );
    const packages = declared.map(([name, spec]) => ({
      directory: resolve(appDir, "node_modules", name),
      spec,
    }));
    if (packages.some(({ directory }) => !existsSync(resolve(directory, "package.json")))) {
      // Without the machine's global virtual store: these are `file:` directories, which the store cannot hash (pnpm
      // 11.15.1 throws "Cannot read properties of undefined (reading 'split')" in formatGlobalVirtualStorePath), and a
      // local directory gains nothing from sharing. Workaround for that pnpm bug; drop it once pnpm hashes directories.
      const install = spawn(
        "pnpm",
        [
          "install",
          "--ignore-workspace",
          "--frozen-lockfile",
          "--config.enable-global-virtual-store=false",
          "--config.package-import-method=copy",
        ],
        { cwd: appDir, stdio: ["inherit", "inherit", "inherit"] },
      );
      const [status] = await once(install, "close");
      if (interrupted !== undefined) return interrupted;
      if (status !== 0) return status ?? 1;
    }
    if (process.env.EXACT_REFRESH_FILE_DEPENDENCIES === physical) {
      delete process.env.EXACT_REFRESH_FILE_DEPENDENCIES;
      const { installedFileDependencies } = await sdk("file-dependencies.mjs");
      installedFileDependencies(appDir);
    }
    const { installLock, withInstallLock } = await sdk("filesystem.mjs");
    withInstallLock(installLock(appDir), () => {
      for (const { directory, spec } of packages) {
        if (spec.startsWith("file:")) detachPackageFiles(directory);
      }
    });
    const { run } = await sdk("app-cli.mjs");
    await delay(0);
    if (interrupted !== undefined) return interrupted;
    return run({
      dir: appDir,
      name: "app",
      exact2: physical,
      args: process.argv.slice(2),
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

// Different checkouts can prefer the same fixture port. Take the turn through
// setup and teardown before an occupied port can be considered foreign.
async function lockFixturePort(port, run) {
  const { filesystemLock } = await sdk("filesystem.mjs");
  const lockRoot = resolve(homedir(), ".cache/pi-superagent/fixture-ports");
  const lock = `${port}/.lock`;
  mkdirSync(resolve(lockRoot, String(port)), { recursive: true, mode: 0o700 });
  let announced = false;
  for (;;) {
    let acquired = false;
    try {
      return await filesystemLock(lockRoot, lock, () => {
        acquired = true;
        return run();
      });
    } catch (error) {
      if (acquired) throw error;
      // The pinned helper can report ENOENT on a contested lock on macOS.
      const busy =
        error.message === "stream is locked by another publisher" ||
        (error.code === "ENOENT" && existsSync(resolve(lockRoot, lock)));
      if (!busy) throw error;
      if (!announced) console.error(`Waiting for fixture port ${port}`);
      announced = true;
      await delay(1_000);
    }
  }
}

const fixture = process.env.FIXTURE_URL ? new URL(process.env.FIXTURE_URL) : undefined;
if (fixture?.hostname !== "127.0.0.1") process.exit(await launch());

const preferred = Number(fixture.port);
process.exit(
  await withFixturePort(preferred, lockFixturePort, (port) => {
    if (port !== preferred) {
      console.error(`Fixture port ${preferred} is occupied, using ${port}`);
      const origin = `http://127.0.0.1:${port}`;
      process.env.FIXTURE_URL = origin;
      process.env.FIXTURE_SOCKET_URL = `ws://127.0.0.1:${port}`;
      process.env.EXACT_BACKEND_ORIGIN = origin;
    }
    return launch();
  }),
);
