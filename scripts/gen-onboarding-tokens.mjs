// Generates src/onboarding-tokens.css from app.forma: the hosted setup pages colours are the designs, not a
// second copy of them. The dark side of each token is what the page uses (it starts in dark appearance); the
// layout tokens below the colours are the page's own until the design owns lengths for them too.
//   node scripts/gen-onboarding-tokens.mjs   writes the file
// The drift test (test/onboarding-tokens.test.ts) fails when the file and the design disagree.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

/** The page's colour variables, each from one design token's dark side. */
const COLORS = [
  ["--color-paper", "surface.page"],
  ["--color-panel", "surface.sidebar"],
  ["--color-field", "surface.well"],
  ["--color-hover", "surface.hover"],
  ["--color-ink", "text.primary"],
  ["--color-secondary", "text.secondary"],
  ["--color-muted", "text.tertiary"],
  ["--color-rule", "line.hair"],
  ["--color-field-edge", "line.strong"],
  ["--color-accent", "fill.accent"],
  ["--color-accent-hover", "fill.accent-hover"],
  ["--color-accent-ink", "ink.on-accent"],
  ["--color-focus", "focus.ring"],
  ["--color-fail", "signal.fail"],
  ["--color-fail-well", "signal.fail-soft"],
];

/** The page's own layout tokens, kept here until the design carries lengths for them. */
const LAYOUT = `  --font-display: "Geist Display", system-ui, sans-serif;
  --font-body: system-ui, sans-serif;
  --font-code: ui-monospace, monospace;
  --container: 68rem;
  --gutter: clamp(1.25rem, 4vw, 3rem);
  --space-xs: 0.5rem;
  --space-sm: 0.75rem;
  --space-md: 1rem;
  --space-lg: 1.5rem;
  --space-xl: 2rem;
  --radius: 0.75rem;
  --control: 2.75rem;`;

const sixDigits = (hex) => (hex.length === 9 ? `#${hex.slice(1, 7)}` : hex);

export function evalTokens() {
  const out = spawnSync(
    process.execPath,
    ["scripts/exact-build.mjs", "exact", "contract", "forma", "eval", "."],
    {
      encoding: "utf8",
    },
  );
  if (out.status !== 0) throw new Error(`forma eval failed: ${out.stderr}`);
  const tokens = new Map();
  for (const line of out.stdout.split("\n")) {
    const match = /^([\w.-]+) = light-dark\((#[0-9a-fA-F]{8}), (#[0-9a-fA-F]{8})\)$/.exec(
      line.trim(),
    );
    if (match) tokens.set(match[1], { light: sixDigits(match[2]), dark: sixDigits(match[3]) });
  }
  return tokens;
}

export function generate(tokens = evalTokens()) {
  const missing = COLORS.filter(([, token]) => !tokens.has(token)).map(([, token]) => token);
  if (missing.length > 0) throw new Error(`app.forma has no token for: ${missing.join(", ")}`);
  const colors = COLORS.map(([name, token]) => `  ${name}: ${tokens.get(token).dark};`).join("\n");
  return `:root {
  color-scheme: dark;
${colors}
${LAYOUT}
}
`;
}

export function write() {
  writeFileSync("src/onboarding-tokens.css", generate());
}

if (process.argv[1] && process.argv[1].endsWith("gen-onboarding-tokens.mjs")) {
  write();
}
