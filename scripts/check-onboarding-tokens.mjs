// The hosted setup page wears the design: this check regenerates its tokens from app.forma and refuses a file or a
// variable the page uses that the design does not answer. Runs in `pnpm check`, before the build.
//   node scripts/check-onboarding-tokens.mjs
import { readFileSync } from "node:fs";
import { generate } from "./gen-onboarding-tokens.mjs";

const committed = readFileSync("src/onboarding-tokens.css", "utf8");
const expected = generate();
if (committed !== expected) {
  console.error(
    "src/onboarding-tokens.css does not match app.forma. Run: node scripts/gen-onboarding-tokens.mjs",
  );
  process.exit(1);
}

const style = readFileSync("src/onboarding-style.ts", "utf8");
const used = [...style.matchAll(/var\(--(color-[\w-]+)[,)]/g)].map((m) => `--${m[1]}`);
const defined = new Set([...committed.matchAll(/(--[\w-]+):/g)].map((m) => m[1]));
const missing = [...new Set(used)].filter((name) => !defined.has(name));
if (missing.length > 0) {
  console.error(
    `The setup page uses colours the generated tokens do not define: ${missing.join(", ")}`,
  );
  process.exit(1);
}
console.log("onboarding tokens match the design");
