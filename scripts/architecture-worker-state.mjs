import { execFileSync } from "node:child_process";
import { parseSync } from "vite";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const requested = process.argv[2] ?? "HEAD";
const revision = git("rev-parse", "--verify", "--end-of-options", requested + "^{commit}").trim();
const files = git("ls-tree", "--full-tree", "-r", "-z", "--name-only", revision, "src")
  .split("\0")
  .filter((path) => path.endsWith(".ts"));

const definitions = new Set(["defineDoc", "defineDocFamily", "defineTask"]);
const writeOperations = new Set(["put", "delete", "deleteAll", "setAlarm", "deleteAlarm"]);
const documents = [];
const tasks = [];
const storageWrites = [];
const sqliteTables = [];

function* nodes(value, parent) {
  if (value === null || typeof value !== "object") return;
  const isNode = typeof value.type === "string";
  if (isNode) yield { node: value, parent };
  for (const child of Object.values(value)) yield* nodes(child, isNode ? value : parent);
}

const property = (object, name) =>
  object?.properties?.find(({ key }) => key?.name === name || key?.value === name)?.value;

for (const file of files) {
  const source = git("show", `${revision}:${file}`);
  const { program, errors } = parseSync(file, source, { lang: "ts" });
  if (errors.length > 0)
    throw Error(`Could not read Worker state in ${file}: ${JSON.stringify(errors)}`);

  const line = (node) => source.slice(0, node.start).split("\n").length;
  const expression = (node) =>
    node?.type === "Literal"
      ? node.value
      : node && source.slice(node.start, node.end).replace(/\s+/gu, " ");
  const factoryNames = new Map();
  const constants = new Map();

  for (const top of program.body) {
    if (top.type === "ImportDeclaration" && top.source.value === "@earendil-works/pi-durable") {
      for (const { imported, local } of top.specifiers) {
        if (definitions.has(imported?.name)) factoryNames.set(local.name, imported.name);
      }
    }
    const statement = top.type === "ExportNamedDeclaration" ? top.declaration : top;
    if (statement?.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (declaration.id.type !== "Identifier") continue;
      if (statement.kind === "const" && declaration.init?.type === "Literal")
        constants.set(declaration.id.name, declaration.init.value);
    }
  }

  const value = (node) =>
    node?.type === "Identifier" && constants.has(node.name)
      ? constants.get(node.name)
      : expression(node);

  for (const { node, parent } of nodes(program)) {
    if (node.type !== "CallExpression") continue;
    const factory = node.callee.type === "Identifier" && factoryNames.get(node.callee.name);
    if (factory) {
      const binding =
        parent?.type === "VariableDeclarator" &&
        parent.init === node &&
        parent.id.type === "Identifier"
          ? parent
          : undefined;
      const definition = node.arguments[0];
      const task = factory === "defineTask";
      (task ? tasks : documents).push({
        file,
        line: line(binding ?? node),
        name: binding?.id.name,
        constructor: factory,
        kind: value(property(definition, task ? "name" : "kind")),
        scope: value(property(definition, "scope")),
      });
    }
    if (node.callee.type !== "MemberExpression") continue;
    const operation = node.callee.property.name;
    if (operation === "exec") {
      const sql = expression(node.arguments[0]);
      if (typeof sql !== "string") continue;
      for (const [, table] of sql.matchAll(/\bCREATE TABLE(?: IF NOT EXISTS)?\s+([\w]+)/giu))
        sqliteTables.push({ file, line: line(node), table });
    }
    if (writeOperations.has(operation)) {
      const receiver = expression(node.callee.object);
      if (["storage", "journal", "tx"].includes(receiver) || /(?:\.|#)storage$/u.test(receiver))
        storageWrites.push({
          file,
          line: line(node),
          receiver,
          operation,
          key: value(node.arguments[0]),
        });
    }
  }
}

console.log(
  JSON.stringify(
    { revision, coverage: files.length, documents, tasks, storageWrites, sqliteTables },
    null,
    2,
  ),
);
