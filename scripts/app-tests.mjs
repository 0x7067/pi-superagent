// The web app's tests one by one, and the split of them into shards that CI runs at once (exact-build.mjs --shard).
// Each test starts from its own reset and app/*.test.contract hold only tests and comments, so a test runs the same
// in any file and any order. Shards are filled from app/test-times.json, each test's recorded execution time
// (scripts/app-test-times.mjs writes it): the longest test goes to the emptiest shard, then the next longest. A test
// the record lacks counts as the recorded average.
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";

export const appDir = resolve(import.meta.dirname, "..", "app");
export const timesFile = resolve(appDir, "test-times.json");

/**
 * A test's picked files are named from the file that holds it: a shard lives in app/.shards, so a link beside it reaches
 * the app's own fixtures (`fixtures/photo.png` is the same file in a shard and in app/*.test.contract).
 */
export const linkShardFixtures = () => {
  mkdirSync(resolve(appDir, ".shards"), { recursive: true });
  const link = resolve(appDir, ".shards", "fixtures");
  if (!existsSync(link)) symlinkSync(resolve(appDir, "fixtures"), link, "dir");
};

/** Every test of app/*.test.contract, in file order: its name and its text from its `test "` line to the next. */
export const appTests = () =>
  readdirSync(appDir)
    .filter((file) => file.endsWith(".test.contract"))
    .sort()
    .flatMap((file) =>
      // Lines before a file's first test are the file's own notes.
      readFileSync(resolve(appDir, file), "utf8")
        .split(/^(?=test ")/m)
        .filter((block) => block.startsWith('test "'))
        .map((block) => ({ name: /^test "([^"]*)"/.exec(block)[1], text: `${block.trimEnd()}\n` })),
    );

/** The tests of shard `index` (1-based) of `count`, in file order. */
export const shardTests = (tests, index, count) => {
  const recorded = existsSync(timesFile) ? JSON.parse(readFileSync(timesFile, "utf8")) : {};
  const known = tests.map((test) => recorded[test.name]).filter(Number.isFinite);
  const average = known.length > 0 ? known.reduce((sum, ms) => sum + ms, 0) / known.length : 1;
  const totals = Array.from({ length: count }, () => 0);
  const owner = new Map();
  const longestFirst = tests
    .map((test, at) => ({ at, ms: recorded[test.name] ?? average }))
    .sort((a, b) => b.ms - a.ms || a.at - b.at);
  for (const { at, ms } of longestFirst) {
    const emptiest = totals.indexOf(Math.min(...totals));
    totals[emptiest] += ms;
    owner.set(at, emptiest);
  }
  return tests.filter((_, at) => owner.get(at) === index - 1);
};
