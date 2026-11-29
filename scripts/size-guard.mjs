// Fails when a source file under app/ or src/ grows past its ceiling, or a screen crosses a declared dependency or state boundary.
// Usage: node scripts/size-guard.mjs (run by `pnpm lint`).
// `--print` lists file sizes. `--ownership [revision]` prints the App declarations and cross-file writes.
//
// Several agents change this repository at once, and their changes collide in a file every feature appends to
// (AGENTS.md, "Where code goes"). The ceilings in scripts/size-limits.json keep such a file from growing back: a file
// without one may hold `default` lines. A ceiling only goes down: a change that splits a file lowers it to the new
// size plus a tenth, and a change that would raise one moves its code to the feature's own file instead.
//
// A file in app/screens/ uses only the shapes, the leaf components, Exact's packages and the regions `regions` names
// for it (the chat's composer, approval card, details panel and computer); what a screen shares with another reaches
// it through the root's `provide`, so one screen's change never reaches into another's file.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { importsOf, localImportTargets } from "./source-imports.mjs";

const root = resolve(import.meta.dirname, "..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const isAppContract = (path) =>
  path.startsWith("app/") && path.endsWith(".contract") && !path.endsWith(".test.contract");

const exactName = "[A-Za-z_][A-Za-z_0-9]*(?:-[A-Za-z][A-Za-z_0-9]*)*";
const refreshClause = new RegExp(
  String.raw`(?:^|[ \t])refreshes[ \t]+(${exactName}(?:[ \t]*,[ \t]*${exactName})*)`,
  "u",
);
const refreshAction = new RegExp(String.raw`^refresh[ \t]+(${exactName})[ \t]*$`, "u");
const routeDeclaration = new RegExp(String.raw`^routes[ \t]+(${exactName})$`, "u");
const slotDeclaration = new RegExp(String.raw`^(state|mutation|resource)[ \t]+(${exactName})`, "u");
const writeAction = new RegExp(String.raw`^(?:send[ \t]+)?(${exactName})[ \t]*=(?!=)`, "u");
const mutationShape = /^mutation[ \t]+\S+[ \t]+as[ \t]+shape[ \t]+\S+/u;
const beforeComment = (content) => content.split("//", 1)[0].trimEnd();
// Exact ignores indentation inside brackets. The scanner keeps brackets in comments and strings out of the count.
function bracketDelta(line) {
  const interpolations = [];
  let quote = "";
  let depth = 0;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    const next = line[index + 1];
    if (quote !== "") {
      if (character === "\\") index++;
      else if (character === quote) quote = "";
      else if (quote === "`" && character === "$" && next === "{") {
        interpolations.push(depth);
        quote = "";
        index++;
      }
    } else if (character === "/" && next === "/") {
      break;
    } else if (character === '"' || character === "`") {
      quote = character;
    } else if (character === "}" && interpolations.at(-1) === depth) {
      interpolations.pop();
      quote = "`";
    } else if ("([{".includes(character)) {
      depth++;
    } else if (")]}".includes(character)) {
      depth--;
    }
  }
  return depth;
}

const ownershipAt = process.argv.indexOf("--ownership", 2);
const ref = ownershipAt < 0 ? undefined : process.argv[ownershipAt + 1];
if (ref !== undefined && !ref.startsWith("--")) {
  const revision = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
  const contracts = git("ls-tree", "--full-tree", "-r", "-z", "--name-only", revision, "--", "app")
    .split("\0")
    .filter(isAppContract);
  const members = new Map(
    contracts.map((path) => [path, appMembers(git("show", `${revision}:${path}`))]),
  );
  console.log(JSON.stringify({ revision, ...appOwnership(members) }, null, 2));
  process.exit(0);
}

const limits = JSON.parse(readFileSync(join(root, "scripts/size-limits.json"), "utf8"));
const mounts = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8")).typescript.sources;
const SOURCE = /\.(?:ts|mts|mjs|js|contract|forma)$/;
const SHARED_SCREEN_FILES = ["shapes.contract", "parts.contract"];

const files = git("ls-files", "--cached", "--others", "--exclude-standard", "-z", "app", "src")
  .split("\0")
  .filter((path) => SOURCE.test(path));

const problems = [];
const rows = [];
const membersByFile = new Map();

// A members App block lets a feature extend App without giving up file ownership.

function refreshedByMutation(clauses, line) {
  const targets = refreshClause.exec(beforeComment(clauses))?.[1];
  return targets === undefined
    ? []
    : targets.split(/[ \t]*,[ \t]*/u).map((name) => ({ name, line, effect: "refresh" }));
}

function appMembers(text) {
  const slots = [];
  const writes = [];
  let memberIndent;
  let inApp = false;
  let member;
  let brackets = 0;
  for (const [at, line] of text.split("\n").entries()) {
    const content = line.trimStart();
    if (content === "" || content.startsWith("//")) continue;
    if (brackets > 0) {
      brackets += bracketDelta(content);
      continue;
    }
    const indent = line.length - content.length;
    if (indent === 0) {
      // Exact permits line comments after these keyword-and-name headers.
      const header = beforeComment(content);
      const routeStack = routeDeclaration.exec(header);
      if (routeStack) slots.push({ kind: "state", name: routeStack[1], line: at + 1 });
      inApp = /^(?:component|members)[ \t]+App$/u.test(header);
      memberIndent = undefined;
      member = undefined;
    } else if (inApp) {
      memberIndent ??= indent;
      if (indent === memberIndent) {
        const slot = slotDeclaration.exec(content);
        if (slot) slots.push({ kind: slot[1], name: slot[2], line: at + 1 });
        member = /^action\s/u.test(content) ? "action" : slot?.[1];
        if (member === "action") brackets = bracketDelta(content);
        if (member === "mutation") {
          const shape = mutationShape.exec(content);
          if (shape) writes.push(...refreshedByMutation(content.slice(shape[0].length), at + 1));
        }
      } else if (indent > memberIndent && member === "action") {
        brackets = bracketDelta(content);
        const write = writeAction.exec(content);
        if (write) writes.push({ name: write[1], line: at + 1 });
        const refresh = refreshAction.exec(beforeComment(content));
        if (refresh) writes.push({ name: refresh[1], line: at + 1, effect: "refresh" });
      } else if (indent > memberIndent && member === "mutation") {
        writes.push(...refreshedByMutation(content, at + 1));
      }
    }
  }
  return { slots, writes };
}
for (const path of files) {
  let text;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    continue; // listed by git, deleted in the working tree
  }
  if (isAppContract(path)) membersByFile.set(path, appMembers(text));
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const ceiling = limits.files[path] ?? limits.default;
  rows.push({ path, lines, ceiling });
  if (lines > ceiling)
    problems.push(
      `${path}: ${lines} lines, past its ceiling of ${ceiling}. Move a feature's code to its own file ` +
        `(AGENTS.md, "Where code goes") rather than raising the ceiling.`,
    );
  if (path.startsWith("app/screens/") && path.endsWith(".contract")) {
    const allowed = new Set(
      [...SHARED_SCREEN_FILES, ...(limits.regions[path] ?? [])].map(
        (file) => `app/screens/${file}`,
      ),
    );
    for (const { specifier } of importsOf(path, text)) {
      const [target] = localImportTargets(path, specifier, mounts);
      if (target !== undefined && !allowed.has(target))
        problems.push(
          `${path} uses ${target}: a screen shares shapes.contract, parts.contract and its declared regions; ` +
            "state shared across screens comes through the root's `provide`.",
        );
    }
  }
}
for (const path of Object.keys(limits.files))
  if (!rows.some((row) => row.path === path))
    problems.push(`scripts/size-limits.json names ${path}, which is gone: remove its ceiling.`);

function appOwnership(membersByFile) {
  const declarations = [...membersByFile].flatMap(([path, members]) =>
    members.slots.map((slot) => ({ ...slot, path })),
  );
  const ownedSlots = new Map(declarations.map(({ name, path }) => [name, path]));
  const crossFileWrites = [];
  for (const [path, members] of membersByFile) {
    for (const write of members.writes) {
      const owner = ownedSlots.get(write.name);
      if (owner !== undefined && owner !== path) crossFileWrites.push({ ...write, path, owner });
    }
  }
  return { declarations, crossFileWrites };
}

const ownership = appOwnership(membersByFile);
for (const { path, line, name, owner, effect } of ownership.crossFileWrites) {
  const verb = effect === "refresh" ? "refreshes" : "writes";
  problems.push(`${path}:${line} ${verb} ${name}, owned by ${owner}. Call its action instead.`);
}

if (ownershipAt >= 0) console.log(JSON.stringify(ownership, null, 2));
else if (process.argv.includes("--print"))
  for (const { path, lines, ceiling } of rows.toSorted((a, b) => b.lines - a.lines).slice(0, 30))
    console.log(`${String(lines).padStart(6)} / ${String(ceiling).padEnd(6)} ${path}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`size-guard: ${problem}`);
  process.exit(1);
}
