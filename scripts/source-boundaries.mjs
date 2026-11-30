import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";
import { dependencyCycles } from "./source-cycles.mjs";
import {
  importsOf,
  isSourceModule,
  localImportPath,
  localImportTargets,
} from "./source-imports.mjs";

const root = resolve(import.meta.dirname, "..");
const mounts = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8")).typescript.sources;
const shared = new Set([
  "src/approval-protocol.ts",
  "src/approval-rules.ts",
  "src/base64.ts",
  "src/bot-identity.ts",
  "src/computer-disk.ts",
  "src/connector-title.ts",
  "src/display-text.ts",
  "src/draft.ts",
  "src/identity.ts",
  "src/image.ts",
  "src/protocol.ts",
  "src/record.ts",
  "src/recurrence.ts",
  "src/request-ids.ts",
  "src/said.ts",
  "src/teaching-policy.ts",
  "src/voice-recording.ts",
]);
const isClient = (file) => file.startsWith("src/client/");
const isAppSource = (file) =>
  file.startsWith("app/") && !file.startsWith("app/server/") && file !== "app/exact.mjs";
const isHostModule = (specifier) =>
  isBuiltin(specifier) ||
  /^(?:node|cloudflare|bun):/u.test(specifier) ||
  /^@earendil-works\/[^/]+(?:\/[^/]+)*\/(?:cloudflare|node)(?:\/|$)/u.test(specifier);
const paths = new Set(
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && existsSync(join(root, file))),
);
const files = new Set([...paths].filter(isSourceModule));

const edges = [];
for (const file of files) {
  const app = isAppSource(file);
  const clientRuntime = app || isClient(file) || shared.has(file);

  const source = readFileSync(join(root, file), "utf8");
  const productSource =
    (file.startsWith("src/") || file.startsWith("app/")) && file !== "app/exact.mjs";
  const onComputedImport = productSource
    ? (offset) => {
        const line = source.slice(0, offset).split("\n").length;
        console.error(
          `source boundary: ${file}:${line} uses a dynamic import without a literal specifier. The dependency graph needs the module path.`,
        );
        process.exitCode = 1;
      }
    : undefined;
  for (const { specifier, kind } of importsOf(file, source, onComputedImport)) {
    const targets = localImportTargets(file, specifier, mounts, kind);
    const resolved = targets.find((path) => paths.has(path));
    if (files.has(resolved)) edges.push({ from: file, to: resolved, kind, resolution: "local" });
    const target = resolved ?? targets[0];
    if (target === "app/session.ts" && file !== "app/app.ts") {
      console.error(
        `source boundary: ${file} imports ${target}. Only app/app.ts composes the workspace session.`,
      );
      process.exitCode = 1;
      continue;
    }
    if (!file.startsWith("app/") && target?.startsWith("app/")) {
      console.error(
        `source boundary: ${file} imports ${target}. App modules belong to Exact and its fixture.`,
      );
      process.exitCode = 1;
      continue;
    }
    const written =
      app && kind !== "Exact" && resolved !== undefined
        ? localImportPath(file, specifier)
        : undefined;
    if (written !== undefined && !written.startsWith("app/")) {
      console.error(
        `source boundary: ${file} imports ${JSON.stringify(specifier)} outside the App. Use a configured Exact source mount.`,
      );
      process.exitCode = 1;
      continue;
    }
    if (productSource && kind !== "type" && targets.length > 0 && resolved === undefined) {
      console.error(
        `source boundary: ${file} imports ${JSON.stringify(specifier)}, which does not resolve to a Git-visible local file.`,
      );
      process.exitCode = 1;
      continue;
    }
    if (kind === "type" || !clientRuntime) continue;
    if (target === undefined) {
      if (!isHostModule(specifier)) continue;
      console.error(`source boundary: ${file} imports host module ${JSON.stringify(specifier)}.`);
    } else {
      if (app && isAppSource(target)) continue;
      if (shared.has(target) || (!shared.has(file) && isClient(target))) continue;
      console.error(
        `source boundary: ${file} imports ${target}. Use the shared protocol or pass data into the app instead.`,
      );
    }
    process.exitCode = 1;
  }
}

const runtimeImports = new Map();
for (const { from, to, kind } of edges) {
  if (kind === "type") continue;
  if (!runtimeImports.has(from)) runtimeImports.set(from, []);
  runtimeImports.get(from).push(to);
}

const runtimeBoundaries = [
  {
    // The directory owns serialized rows. The template store composes them with the decoder.
    entry: "src/session-index.ts",
    forbidden: new Set(["src/templates.ts"]),
    message: "the directory reaches the template decoder",
    instruction: "Compose decoding in the template store.",
  },
  {
    // Signed-in workspace HTTP dispatch calls execution through typed Session RPCs.
    entry: "src/workspace-routes.ts",
    forbidden: new Set([
      "src/apps.ts",
      "src/browser.ts",
      "src/chat.ts",
      "src/pages.ts",
      "src/session.ts",
      "src/templates.ts",
      "src/triggers.ts",
    ]),
    message: "workspace HTTP runtime reaches an execution module",
    instruction: "Use a Session RPC.",
  },
];
for (const { entry, forbidden, message, instruction } of runtimeBoundaries) {
  const visited = new Set([entry]);
  const paths = [[entry]];
  for (const path of paths) {
    const file = path.at(-1);
    if (forbidden.has(file)) {
      console.error(`source boundary: ${message} through ${path.join(" -> ")}. ${instruction}`);
      process.exitCode = 1;
      continue;
    }
    for (const target of runtimeImports.get(file) ?? []) {
      if (visited.has(target)) continue;
      visited.add(target);
      paths.push([...path, target]);
    }
  }
}

for (const cycle of dependencyCycles(files, edges, true)) {
  console.error(`source boundary: dependency cycle among ${cycle.join(", ")}.`);
  process.exitCode = 1;
}
