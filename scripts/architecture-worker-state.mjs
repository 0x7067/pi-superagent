import { execFileSync } from "node:child_process";
import { parseSync } from "vite";
import { localImportTargets } from "./source-imports.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const args = process.argv.slice(2);
const check = args.includes("--check");
const requested = args.find((arg) => arg !== "--check") ?? "HEAD";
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
const schemaOwners = new Map();
const schemaErrors = [];

function* nodes(value, parent) {
  if (value === null || typeof value !== "object") return;
  const isNode = typeof value.type === "string";
  if (isNode) yield { node: value, parent };
  for (const child of Object.values(value)) yield* nodes(child, isNode ? value : parent);
}

const property = (object, name) =>
  object?.properties?.find(
    ({ type, computed, key }) =>
      type === "Property" && !computed && (key.name === name || key.value === name),
  )?.value;

function literalValue(node) {
  if (node?.type === "Literal") return node.value;
  if (
    node?.type === "UnaryExpression" &&
    (node.operator === "-" || node.operator === "+") &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number"
  )
    return node.operator === "-" ? -node.argument.value : node.argument.value;
}

// Read exported scalar values and flat literal tables. Runtime or computed values stay as source expressions.
function exportedLiteral(init) {
  const scalar = literalValue(init);
  if (typeof scalar === "string" || typeof scalar === "number") return scalar;
  if (
    init?.type !== "TSAsExpression" ||
    init.typeAnnotation.typeName?.name !== "const" ||
    init.expression.type !== "ObjectExpression"
  )
    return undefined;
  const table = new Map();
  for (const entry of init.expression.properties) {
    if (
      entry.type !== "Property" ||
      entry.computed ||
      entry.value.type !== "Literal" ||
      typeof entry.value.value !== "string"
    )
      return undefined;
    table.set(entry.key.name ?? entry.key.value, entry.value.value);
  }
  return table;
}

function readModule(file) {
  const source = git("show", `${revision}:${file}`);
  const { program, errors } = parseSync(file, source, { lang: "ts" });
  if (errors.length > 0)
    throw Error(`Could not read Worker state in ${file}: ${JSON.stringify(errors)}`);
  const exports = new Map();
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.kind !== "const")
      continue;
    for (const { id, init } of statement.declaration.declarations) {
      if (id.type !== "Identifier") continue;
      const literal = exportedLiteral(init);
      if (literal !== undefined) exports.set(id.name, literal);
    }
  }
  return { source, program, exports };
}

function recordBinding(pattern, names) {
  if (pattern?.type === "Identifier") names.add(pattern.name);
  if (pattern?.type === "AssignmentPattern") recordBinding(pattern.left, names);
  if (pattern?.type === "RestElement") recordBinding(pattern.argument, names);
  if (pattern?.type === "ArrayPattern")
    for (const element of pattern.elements) recordBinding(element, names);
  if (pattern?.type === "ObjectPattern")
    for (const entry of pattern.properties) recordBinding(entry.value ?? entry.argument, names);
}

function possibleShadows(program, fileDeclarations) {
  const names = new Set();
  for (const { node } of nodes(program)) {
    if (
      !fileDeclarations.has(node) &&
      (node.type === "VariableDeclarator" || node.type.endsWith("Declaration"))
    )
      recordBinding(node.id, names);
    if (node.type === "ClassExpression" || node.type === "FunctionExpression")
      recordBinding(node.id, names);
    if (node.type === "CatchClause") recordBinding(node.param, names);
    if (Array.isArray(node.params)) for (const param of node.params) recordBinding(param, names);
  }
  return names;
}

const modules = new Map(files.map((file) => [file, readModule(file)]));

for (const [file, { source, program }] of modules) {
  const line = (node) => source.slice(0, node.start).split("\n").length;
  const expression = (node) =>
    node?.type === "Literal"
      ? node.value
      : node && source.slice(node.start, node.end).replace(/\s+/gu, " ");
  const factoryNames = new Map();
  const constants = new Map();
  const imports = new Map();
  const topLevelInitializers = new Set();
  const fileDeclarations = new Set();

  for (const top of program.body) {
    if (top.type === "ImportDeclaration" && top.source.value === "@earendil-works/pi-durable") {
      for (const { imported, local } of top.specifiers) {
        if (definitions.has(imported?.name)) factoryNames.set(local.name, imported.name);
      }
    } else if (top.type === "ImportDeclaration" && top.importKind !== "type") {
      const target = localImportTargets(file, top.source.value, {}).find((path) =>
        modules.has(path),
      );
      const exports = modules.get(target)?.exports;
      for (const { imported, local, importKind } of top.specifiers) {
        if (importKind === "type") continue;
        const value = exports?.get(imported?.name);
        if (value !== undefined) imports.set(local.name, value);
      }
    }
    const statement = top.type === "ExportNamedDeclaration" ? top.declaration : top;
    if (statement?.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      fileDeclarations.add(declaration);
      if (declaration.id.type !== "Identifier") continue;
      topLevelInitializers.add(declaration.init);
      const literal = literalValue(declaration.init);
      if (statement.kind === "const" && literal !== undefined)
        constants.set(declaration.id.name, literal);
    }
  }

  const shadows =
    imports.size + factoryNames.size + constants.size === 0
      ? new Set()
      : possibleShadows(program, fileDeclarations);
  const usesFileBinding = (name, topLevel) => topLevel || !shadows.has(name);
  const importedValue = (name, topLevel) =>
    usesFileBinding(name, topLevel) ? imports.get(name) : undefined;
  const resolvedValue = (node, topLevel) => {
    if (node?.type === "Identifier") {
      const imported = importedValue(node.name, topLevel);
      if (typeof imported === "string" || typeof imported === "number") return imported;
      if (usesFileBinding(node.name, topLevel)) return constants.get(node.name);
    }
    if (node?.type === "MemberExpression" && node.object.type === "Identifier") {
      const imported = importedValue(node.object.name, topLevel);
      const key = node.computed
        ? node.property.type === "Literal" && node.property.value
        : node.property.name;
      if (imported instanceof Map && imported.has(key)) return imported.get(key);
    }
    return literalValue(node);
  };
  const declaredValue = (node, topLevel) => {
    const resolved = resolvedValue(node, topLevel);
    return resolved === undefined ? expression(node) : resolved;
  };

  for (const { node, parent } of nodes(program)) {
    if (node.type !== "CallExpression") continue;
    const topLevel = topLevelInitializers.has(node);
    const factory =
      node.callee.type === "Identifier" &&
      usesFileBinding(node.callee.name, topLevel) &&
      factoryNames.get(node.callee.name);
    if (factory) {
      const binding =
        parent?.type === "VariableDeclarator" &&
        parent.init === node &&
        parent.id.type === "Identifier"
          ? parent
          : undefined;
      const definition = node.arguments[0];
      const task = factory === "defineTask";
      const location = line(binding ?? node);
      const kindField = property(definition, task ? "name" : "kind");
      const scopeField = property(definition, "scope");
      const versionField = property(definition, "version");
      (task ? tasks : documents).push({
        file,
        line: location,
        name: binding?.id.name,
        constructor: factory,
        kind: declaredValue(kindField, topLevel),
        scope: declaredValue(scopeField, topLevel),
        version: declaredValue(versionField, topLevel),
        ...(property(definition, "migrate") === undefined ? {} : { migrationDeclared: true }),
      });
      if (
        check &&
        definition?.type === "ObjectExpression" &&
        definition.properties.every(({ type, computed }) => type === "Property" && !computed)
      ) {
        const owner = `${file}:${location}`;
        const version = resolvedValue(versionField, topLevel);
        if (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
          schemaErrors.push(`${owner} schema version must be a positive integer`);

        const kind = resolvedValue(kindField, topLevel);
        const scope = resolvedValue(scopeField, topLevel);
        if (typeof kind === "string" && (task || typeof scope === "string")) {
          const identity = JSON.stringify([factory, kind, task ? undefined : scope]);
          const first = schemaOwners.get(identity);
          if (first === undefined) schemaOwners.set(identity, owner);
          else
            schemaErrors.push(
              `duplicate ${task ? "task" : "document"} ${JSON.stringify(kind)} at ${first} and ${owner}`,
            );
        }
      }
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
          key: declaredValue(node.arguments[0], topLevel),
        });
    }
  }
}

if (schemaErrors.length > 0) {
  console.error(schemaErrors.join("\n"));
  process.exitCode = 1;
}

console.log(
  JSON.stringify(
    { revision, coverage: files.length, documents, tasks, storageWrites, sqliteTables },
    null,
    2,
  ),
);
