// The web app's tests one by one, and the split of them into shards that CI runs at once (exact-build.mjs --shard).
// Exact starts a fresh browser and fixture process per test. Shards are filled from app/test-times.json, each test's recorded execution time
// (scripts/app-test-times.mjs writes it): the longest test goes to the emptiest shard, then the next longest. A test
// the record lacks counts as the recorded average.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";

export const appDir = resolve(import.meta.dirname, "..", "app");
export const timesFile = resolve(appDir, "test-times.json");

/** Assemble a selection beside the normal fixtures, in a directory owned by this run. */
export function writeTestSelection(label, tests) {
  const selections = resolve(appDir, ".shards");
  mkdirSync(selections, { recursive: true });
  const directory = mkdtempSync(resolve(selections, `${label}-`));
  const remove = () => rmSync(directory, { recursive: true, force: true });
  try {
    symlinkSync(resolve(appDir, "fixtures"), resolve(directory, "fixtures"), "dir");
    const file = resolve(directory, "selection.test.contract");
    writeFileSync(file, tests.map((test) => test.text).join("\n"));
    return { file: relative(appDir, file), remove };
  } catch (error) {
    remove();
    throw error;
  }
}

const testHeader = /^test[ \t]+"((?:[^"\\]|\\.)*)"/u;
const titleEscapes = { n: "\n", t: "\t", '"': '"', "\\": "\\", "`": "`", $: "$" };

/** Decode the title spelling that Exact's compiler reports as the case name. */
function caseName(header) {
  const [, title] = testHeader.exec(header);
  return title.replace(
    /\\(?:u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))|(.))/gu,
    (sequence, braced, bare, escaped) => {
      const code = braced ?? bare;
      if (code !== undefined) return String.fromCodePoint(parseInt(code, 16));
      const value = titleEscapes[escaped];
      if (value === undefined) throw new Error(`Unknown Exact test title escape ${sequence}`);
      return value;
    },
  );
}

/** What a settings line sets, without its value. */
const setting = (line) => line.replace(/\s+\S+$/u, "");

/**
 * Every test of app/*.test.contract, with its name and source in file order. A shard mixes tests of many files, so
 * a file's settings are copied into its tests. A test that sets the same thing itself keeps its own value.
 */
export const appTests = (directory = appDir) =>
  readdirSync(directory)
    .filter((file) => file.endsWith(".test.contract"))
    .sort()
    .flatMap((file) => {
      const [preamble, ...blocks] = readFileSync(resolve(directory, file), "utf8").split(
        /^(?=test[ \t]+")/m,
      );
      const settings = (testHeader.test(preamble) ? "" : preamble)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("//"));
      return [preamble, ...blocks]
        .filter((block) => testHeader.test(block))
        .map((block) => {
          const [first, ...rest] = block.trimEnd().split("\n");
          const own = new Set(rest.map((line) => setting(line.trim())));
          const carried = settings.filter((line) => !own.has(setting(line)));
          const text = [first, ...carried.map((line) => `  ${line}`), ...rest].join("\n");
          return { file, name: caseName(first), text: `${text}\n` };
        });
    });

/** The recorded or average duration of each test, in file order. */
export const estimateTestTimes = (tests) => {
  const recorded = existsSync(timesFile) ? JSON.parse(readFileSync(timesFile, "utf8")) : {};
  const known = tests.map((test) => recorded[test.name]).filter(Number.isFinite);
  const average = known.length > 0 ? known.reduce((sum, ms) => sum + ms, 0) / known.length : 1;
  return tests.map((test) => recorded[test.name] ?? average);
};

/** The tests of shard `index` (1-based) of `count`, in file order. */
export const shardTests = (tests, index, count) => {
  const totals = Array.from({ length: count }, () => 0);
  const owner = new Map();
  const longestFirst = estimateTestTimes(tests)
    .map((ms, at) => ({ at, ms }))
    .sort((a, b) => b.ms - a.ms || a.at - b.at);
  for (const { at, ms } of longestFirst) {
    const emptiest = totals.indexOf(Math.min(...totals));
    totals[emptiest] += ms;
    owner.set(at, emptiest);
  }
  return tests.filter((_, at) => owner.get(at) === index - 1);
};
