// Prints "true" when the changes since <base> can affect the web app in app/, else "false". CI runs the app's tests
// (about ten minutes) only then.
// Usage: node scripts/app-changed.mjs <base-commit> [--focus]
//
// With --focus, which CI gives a pull request, a change whose app inputs are all features' own files prints the test
// files to run instead of "true": those features' tests and the smoke set. A feature's own files are
// app/screens/<name>.contract, app/data/<name>.ts and app/server/features/<name>.ts; its tests are
// app/<name>.test.contract and each test file whose `// covers:` line names it. Any other app input, or a feature no
// test covers, prints "true". An existing shared input can also focus the run when all of its App
// import paths go through named features. A selection above a third of the estimated suite time runs in parallel shards.
// Main runs every test whatever changed, so a regression one screen's change makes in
// another is found there at the latest.
//
// The app's sources are found by following its imports from its entry points, and the scripts that build and test it
// from theirs, so a module either starts to import is covered without a list to keep up to date. app.json maps the
// app-relative TypeScript mounts such as shared/ to their source directories.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { appTests, estimateTestTimes } from "./app-tests.mjs";
import { importsOf, localImportTargets } from "./source-imports.mjs";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/app-changed.mjs <base-commit>");

// Everything under app/, the scripts that set up and drive Exact, dependencies, and this check itself.
const ALWAYS = [
  /^app\//,
  /^scripts\/exact-[a-z]+\.mjs$/,
  /^scripts\/app-(?:changed|shot)\.mjs$/,
  /^scripts\/source-imports\.mjs$/,
  /^sandbox\/EXACT_(?:LEGACY_)?COMMIT$/,
  /^package\.json$/,
  /^pnpm-(lock|workspace)\.yaml$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^ci\/runner\//,
];

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8"));
const entries = [
  "app/app.ts",
  join("app", manifest.commands.server[1]),
  "scripts/exact-build.mjs",
  "sandbox/exact-setup.mjs",
];

const isFile = (path) => statSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true;
const sources = new Set();
const importers = new Map();
const pending = [...entries];
while (pending.length > 0) {
  const file = pending.pop();
  if (sources.has(file)) continue;
  // Keep missing inputs in the graph so a deleted imported file still triggers the app checks.
  sources.add(file);
  const local = join(root, file);
  if (!isFile(file)) continue;
  const source = readFileSync(local, "utf8");
  for (const { specifier, kind } of importsOf(file, source)) {
    const targets = localImportTargets(file, specifier, manifest.typescript.sources, kind);
    // A removed target may leave a fallback in HEAD. Keep the higher-priority missing paths too.
    for (const target of targets) {
      pending.push(target);
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
      if (isFile(target)) break;
    }
  }
}

const changed = execFileSync(
  "git",
  ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
  {
    cwd: root,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter(Boolean);
const hits = changed.filter(
  (path) => sources.has(path) || ALWAYS.some((pattern) => pattern.test(path)),
);
for (const path of hits) console.error(`app input changed: ${path}`);

// Every focused run starts with these: the app opens, and reloads.
const SMOKE = ["app/entry.test.contract", "app/reload.test.contract"];
const FEATURE_FILE =
  /^app\/(?:screens\/([\w-]+)\.contract|data\/([\w-]+)\.ts|server\/features\/([\w-]+)\.ts)$/;
const TEST_FILE = /^app\/[\w-]+\.test\.contract$/;

/** Feature files through which an existing shared source enters the App. */
function featureImporters(file) {
  if (!file.startsWith("src/") || file.endsWith(".d.ts") || !isFile(file)) return undefined;
  const visited = new Set();
  const pending = [file];
  const features = new Set();
  while (pending.length > 0) {
    const next = pending.pop();
    if (visited.has(next)) continue;
    visited.add(next);
    if (FEATURE_FILE.test(next)) {
      features.add(next);
      continue;
    }
    if (entries.includes(next)) return undefined;
    for (const importer of importers.get(next) ?? []) pending.push(importer);
  }
  return features.size > 0 ? features : undefined;
}

/** The test files the changed `paths` reach, or undefined when one of them is not a feature's own file. */
const focusedTests = (paths) => {
  const tests = readdirSync(join(root, "app"))
    .filter((file) => file.endsWith(".test.contract"))
    .map((file) => {
      const covers = /^\/\/ covers: (.+)$/m.exec(readFileSync(join(root, "app", file), "utf8"));
      return {
        path: `app/${file}`,
        covers: new Set([
          file.slice(0, -".test.contract".length),
          ...(covers?.[1].trim().split(/\s+/) ?? []),
        ]),
      };
    });
  const inputs = new Set();
  for (const path of paths) {
    if (FEATURE_FILE.test(path) || TEST_FILE.test(path)) {
      inputs.add(path);
      continue;
    }
    const owners = featureImporters(path);
    if (owners === undefined) return undefined;
    for (const owner of owners) inputs.add(owner);
  }
  const chosen = new Set(SMOKE);
  for (const path of inputs) {
    if (TEST_FILE.test(path)) {
      if (existsSync(join(root, path))) chosen.add(path);
      continue;
    }
    const feature = FEATURE_FILE.exec(path);
    if (!feature) return undefined;
    const name = feature[1] ?? feature[2] ?? feature[3];
    const covering = tests.filter((test) => test.covers.has(name));
    if (covering.length === 0) return undefined;
    for (const test of covering) chosen.add(test.path);
  }
  const cases = appTests();
  const durations = estimateTestTimes(cases);
  let focusedMs = 0;
  let totalMs = 0;
  for (const [index, test] of cases.entries()) {
    const ms = durations[index];
    totalMs += ms;
    if (chosen.has(`app/${test.file}`)) focusedMs += ms;
  }
  if (focusedMs * 3 > totalMs) {
    console.error(
      "app tests use parallel shards: selection exceeds a third of estimated suite time",
    );
    return undefined;
  }
  return [...chosen].sort().join(" ");
};

const focused =
  process.argv.includes("--focus") && hits.length > 0 ? focusedTests(hits) : undefined;
if (focused) console.error(`app tests focused on: ${focused}`);
console.log(focused ?? (hits.length > 0 ? "true" : "false"));
