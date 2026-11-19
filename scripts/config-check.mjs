// Refuses a `.pi/superagent.yml` that a decision could not read: CI runs it inside `pnpm check`, so a broken file
// cannot merge to main and stop every decision there. It validates the file the way the Worker does, by importing the
// Worker's own parser, so the check and the runtime can never disagree.
// Usage: node scripts/config-check.mjs [path]   (default: .pi/superagent.yml, from the repository root)
import { readFileSync } from "node:fs";
import { CONFIG_PATH, parseConfig } from "../src/github/config.ts";

const path = process.argv[2] ?? CONFIG_PATH;
let text;
try {
  text = readFileSync(path, "utf8");
} catch (error) {
  console.error(
    `${path}: cannot be read: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
try {
  parseConfig(text);
} catch (error) {
  console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
console.log(`${path}: reads`);
