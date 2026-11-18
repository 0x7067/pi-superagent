// Prints "true" when the changes since <base> can affect the web app in app/, else "false". CI runs the app's tests
// (about ten minutes) only then.
// Usage: node scripts/app-changed.mjs <base-commit>
//
// The app's sources are found by following its imports from its entry points, and the scripts that build and test it
// from theirs, so a module either starts to import is covered without a list to keep up to date. app.json maps the
// `./shared/` prefix to src/.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "vite";

const base = process.argv[2];
if (!base) throw new Error("usage: node scripts/app-changed.mjs <base-commit>");

// Everything under app/, the scripts that set up and drive Exact, dependencies, and this check itself.
const ALWAYS = [
  /^app\//,
  /^scripts\/exact-[a-z]+\.mjs$/,
  /^scripts\/app-(?:changed|shot|tests)\.mjs$/,
  /^sandbox\/(?:EXACT_COMMIT|exact-setup\.mjs)$/,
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
console.log(hits.length > 0 ? "true" : "false");
