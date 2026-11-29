import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { appDir } from "./app-tests.mjs";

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
async function launch() {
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
  const declared = Object.keys(
    JSON.parse(readFileSync(resolve(appDir, "package.json"), "utf8")).dependencies ?? {},
  );
  if (declared.some((name) => !existsSync(resolve(appDir, "node_modules", name, "package.json")))) {
    // Without the machine's global virtual store: these are `file:` directories, which the store cannot hash (pnpm
    // 11.15.1 throws "Cannot read properties of undefined (reading 'split')" in formatGlobalVirtualStorePath), and a
    // local directory gains nothing from sharing. Workaround for that pnpm bug; drop it once pnpm hashes directories.
    const install = spawnSync(
      "pnpm",
      [
        "install",
        "--ignore-workspace",
        "--frozen-lockfile",
        "--config.enable-global-virtual-store=false",
      ],
      { cwd: appDir, stdio: ["inherit", "inherit", "inherit"] },
    );
    if (install.error) throw install.error;
    if (install.status !== 0) process.exit(install.status ?? 1);
  }
  const { ensureBun } = await sdk("bun.mjs");
  ensureBun("1.4.2");
  if (process.env.EXACT_REFRESH_FILE_DEPENDENCIES === physical) {
    delete process.env.EXACT_REFRESH_FILE_DEPENDENCIES;
    const { installedFileDependencies } = await sdk("file-dependencies.mjs");
    installedFileDependencies(appDir);
  }
  const { run } = await sdk("app-cli.mjs");
  return run({
    dir: appDir,
    name: "app",
    exact2: physical,
    args: process.argv.slice(2),
  });
}

// The SDK owns its network turn. The launcher only needs exclusivity around the
// checkout link, dependencies and fixture lifetime, which are local to the app.
async function launchFixture() {
  const { filesystemLock } = await sdk("filesystem.mjs");
  const lock = ".exact/fixture-launch/.lock";
  mkdirSync(resolve(appDir, ".exact/fixture-launch"), { recursive: true });
  let announced = false;
  for (;;) {
    let acquired = false;
    try {
      return await filesystemLock(appDir, lock, () => {
        acquired = true;
        return launch();
      });
    } catch (error) {
      if (acquired) throw error;
      // The pinned helper can report ENOENT on a contested lock on macOS.
      const busy =
        error.message === "stream is locked by another publisher" ||
        (error.code === "ENOENT" && existsSync(resolve(appDir, lock)));
      if (!busy) throw error;
      if (!announced) console.error(`Waiting for the app fixture in ${appDir}`);
      announced = true;
      await delay(1_000);
    }
  }
}

const fixture = process.env.FIXTURE_URL ? new URL(process.env.FIXTURE_URL) : undefined;
process.exit(await (fixture?.hostname === "127.0.0.1" ? launchFixture() : launch()));
