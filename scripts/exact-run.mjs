import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, resolve } from "node:path";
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
const { linkCheckout, preservePaths } = await sdk("paths.mjs");
const { physical, spelling, retargeted } = linkCheckout(appDir, undefined, exact);
process.env.EXACT = physical;
process.env.EXACT_FEEDBACK = "0";
process.env.EXACT_CHECKOUT_SPELLING = spelling;
preservePaths(appDir, spelling);
if (retargeted) process.env.EXACT_REFRESH_FILE_DEPENDENCIES = physical;
const { ensureBun } = await sdk("bun.mjs");
ensureBun("1.4.2");
if (process.env.EXACT_REFRESH_FILE_DEPENDENCIES === physical) {
  delete process.env.EXACT_REFRESH_FILE_DEPENDENCIES;
  const { installedFileDependencies } = await sdk("file-dependencies.mjs");
  installedFileDependencies(appDir);
}
const { run } = await sdk("app-cli.mjs");
process.exit(
  await run({ dir: appDir, name: "app", exact2: physical, args: process.argv.slice(2) }),
);
