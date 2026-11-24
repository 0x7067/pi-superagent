// Prints "true" when the changes since <base> can affect the web app in app/, else "false". CI runs the app's tests
// (about ten minutes) only then.
// Usage: node scripts/app-changed.mjs <base-commit> [--focus]
//
// With --focus, which CI gives a pull request, a change whose app inputs are all features' own files prints the test
// files to run instead of "true": those features' tests and the smoke set. A feature's own files are
// app/screens/<name>.contract, app/data/<name>.ts and app/server/features/<name>.ts; its tests are
// app/<name>.test.contract and each test file whose `// covers:` line names it. Any other app input, or a feature no
// test covers, prints "true". Main runs every test whatever changed, so a regression one screen's change makes in
// another is found there at the latest.
//
// The app's sources are found by following its imports from its entry points, and the scripts that build and test it
// from theirs, so a module either starts to import is covered without a list to keep up to date. app.json maps the
// `./shared/` prefix to src/.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "vite";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/app-changed.mjs <base-commit>");

// Everything under app/, the scripts that set up and drive Exact, dependencies, and this check itself.
const ALWAYS = [
  /^app\//,
  /^scripts\/exact-[a-z]+\.mjs$/,
  /^scripts\/app-(?:changed|shot)\.mjs$/,
  /^sandbox\/EXACT_(?:LEGACY_)?COMMIT$/,
  /^package\.json$/,
  /^pnpm-(lock|workspace)\.yaml$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^ci\/runner\//,
];

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8"));
const shared = join(root, "app", manifest.typescript.sources.shared);
const appDir = join(root, "app") + sep;
const entries = [
  "app/app.ts",
  join("app", manifest.commands.server[1]),
  "scripts/exact-build.mjs",
  "sandbox/exact-setup.mjs",
].map((path) => join(root, path));

const sources = new Set();
const pending = [...entries];
while (pending.length > 0) {
  const file = pending.pop();
  if (sources.has(file)) continue;
  sources.add(file);
  const source = readFileSync(file, "utf8");
  const { module } = parseSync(file, source, { lang: "ts" });
  const specifiers = [
    ...module.staticImports.map((entry) => entry.moduleRequest.value),
    ...module.staticExports.flatMap((entry) =>
      entry.entries.map((item) => item.moduleRequest?.value),
    ),
    // A dynamic import's request is an expression; a quoted string is the only one followed here.
    ...module.dynamicImports.map((entry) =>
      source.slice(entry.moduleRequest.start, entry.moduleRequest.end),
    ),
  ].map((request) => request?.replace(/^(["'`])(.*)\1$/, "$2"));
  for (const fileName of specifiers) {
    if (!fileName) continue;
    const target =
      fileName.startsWith("./shared/") && file.startsWith(appDir)
        ? join(shared, fileName.slice("./shared/".length))
        : fileName.startsWith(".")
          ? resolve(dirname(file), fileName)
          : undefined;
    // Package imports change through pnpm-lock.yaml; generated files such as app.contract.d.ts through app/.
    if (target && existsSync(target)) pending.push(target);
  }
}
const appSources = new Set([...sources].map((file) => relative(root, file)));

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
  (path) => appSources.has(path) || ALWAYS.some((pattern) => pattern.test(path)),
);
for (const path of hits) console.error(`app input changed: ${path}`);

// Every focused run starts with these: the app opens, and reloads.
const SMOKE = ["app/entry.test.contract", "app/reload.test.contract"];
const FEATURE_FILE =
  /^app\/(?:screens\/([\w-]+)\.contract|data\/([\w-]+)\.ts|server\/features\/([\w-]+)\.ts)$/;
const TEST_FILE = /^app\/[\w-]+\.test\.contract$/;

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
  const chosen = new Set(SMOKE);
  for (const path of paths) {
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
  return [...chosen].sort().join(" ");
};

const focused =
  process.argv.includes("--focus") && hits.length > 0 ? focusedTests(hits) : undefined;
if (focused) console.error(`app tests focused on: ${focused}`);
console.log(focused ?? (hits.length > 0 ? "true" : "false"));
