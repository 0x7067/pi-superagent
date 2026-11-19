// Latin display subset of app/assets/Geist-SemiBold.ttf, licensed under app/assets/Geist-OFL.txt.
import displayFace from "./onboarding-geist.woff2?inline";
import tokens from "./onboarding-tokens.css?inline";

export const onboardingStyle = `
${tokens}
@font-face {
  font-family: "Geist Display";
  src: url("${displayFace}") format("woff2");
  font-weight: 600;
  font-display: swap;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { font: 1rem/1.5 var(--font-body); scrollbar-color: var(--color-field-edge) var(--color-paper); }
body { margin: 0; background: var(--color-paper); color: var(--color-ink); }
::selection { background: var(--color-accent); color: var(--color-accent-ink); }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 3px; }
main { width: min(100% - 2 * var(--gutter), var(--container)); margin-inline: auto; }
header { min-height: 4.5rem; display: flex; align-items: center; border-bottom: 1px solid var(--color-rule); }
.brand {
  display: inline-flex; align-items: center; gap: var(--space-sm); min-height: var(--control);
  font: 600 1rem/1 var(--font-display); color: var(--color-ink); text-decoration: none;
}
.mark {
  display: grid; place-items: center; width: 2rem; height: 2rem;
  border-radius: 0.375rem; background: var(--color-accent); color: var(--color-accent-ink);
}
.mark svg { width: 1.125rem; height: 1.125rem; }
.layout {
  display: grid; grid-template-columns: minmax(0, 0.78fr) minmax(0, 1.22fr);
  gap: clamp(2rem, 6vw, 5rem); align-items: start;
  padding-block: clamp(2rem, 7vw, 5.5rem);
}
.page-heading { min-width: 0; }
h1,h2 { overflow-wrap: anywhere; text-wrap: balance; }
h1 { margin: 0; font: 600 clamp(2.65rem, 5vw, 4.25rem)/0.99 var(--font-display); letter-spacing: -0.04em; }
h2 { margin: 0 0 var(--space-sm); font: 600 1.65rem/1.12 var(--font-display); letter-spacing: -0.025em; }
p { margin: 0 0 var(--space-md); color: var(--color-secondary); max-width: 65ch; text-wrap: pretty; }
.page-heading p { max-width: 30ch; margin: var(--space-md) 0 0; }
#hero-actions:not(:empty) { margin-top: var(--space-lg); }
.panel,.directory {
  min-width: 0; padding: clamp(1.25rem, 3vw, 2rem);
  border: 1px solid var(--color-rule); border-radius: var(--radius); background: var(--color-panel);
}
.panel > :last-child,.directory > :last-child { margin-bottom: 0; }
.directory { padding-bottom: 0; }
.directory:has(p) { padding-bottom: var(--space-lg); }
.directory ul { margin: var(--space-lg) 0 0; padding: 0; list-style: none; }
.row {
  min-height: 4rem; display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center;
  gap: var(--space-sm); padding: var(--space-sm) var(--space-xs); border-top: 1px solid var(--color-rule);
  color: var(--color-ink); text-decoration: none;
}
.row:hover { background: var(--color-hover); }
.row:active { background: var(--color-field); }
.row-label { display: block; min-width: 0; overflow-wrap: anywhere; font-weight: 650; }
.row-status { display: block; font-size: 0.8125rem; color: var(--color-secondary); }
.row::after {
  content: ""; width: .5rem; height: .5rem; margin: 0 var(--space-xs);
  border-top: 1px solid var(--color-secondary); border-right: 1px solid var(--color-secondary); transform: rotate(45deg);
}
#setup-progress:not(:empty) { margin-top: var(--space-xl); }
.rail ol { margin: 0; padding: 0; list-style: none; }
.rail li {
  position: relative; display: grid; grid-template-columns: 1.75rem minmax(0,1fr);
  align-items: center; gap: var(--space-sm); min-height: 2.75rem; color: var(--color-muted);
  font-size: 0.9375rem;
}
.rail li:not(:last-child)::after {
  content: ""; position: absolute; top: calc(50% + 0.875rem); bottom: calc(-50% + 0.875rem);
  left: calc(0.875rem - 0.5px); width: 1px; background: var(--color-field-edge);
}
.checkpoint {
  width: 1.75rem; height: 1.75rem; display: grid; place-items: center;
  border: 1px solid var(--color-field-edge); border-radius: 50%; font-size: 0.75rem; font-variant-numeric: tabular-nums;
}
.rail [aria-current] { color: var(--color-ink); font-weight: 650; }
.rail [aria-current] .checkpoint { background: var(--color-accent); border-color: var(--color-accent); color: var(--color-accent-ink); }
.rail [data-complete] { color: var(--color-secondary); }
.rail [data-complete] .checkpoint { font-size: 0; color: var(--color-accent); }
.rail [data-complete] .checkpoint::before {
  content: ""; width: .52rem; height: .3rem; border: solid currentColor;
  border-width: 0 0 2px 2px; transform: translateY(-1px) rotate(-45deg);
}
.connection { margin: 0 0 var(--space-md); }
dt { color: var(--color-muted); font-size: 0.8125rem; }
dd { margin: 0.25rem 0 0; color: var(--color-ink); font-weight: 650; overflow-wrap: anywhere; }
fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
.provider-controls { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 0 var(--space-sm); }
.provider-controls button { justify-self: start; grid-column: 1 / -1; }
button,.button {
  appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: var(--space-xs);
  min-height: var(--control); padding: var(--space-xs) var(--space-md); border: 1px solid transparent; border-radius: 0.5rem;
  font: 650 0.875rem/1.4 var(--font-body); color: var(--color-accent-ink); background: var(--color-accent);
  cursor: pointer; text-decoration: none;
}
button:hover:not(:disabled),.button:hover { background: var(--color-accent-hover); }
button:active:not(:disabled),.button:active { transform: translateY(1px); }
button.secondary { background: transparent; color: var(--color-ink); border-color: var(--color-field-edge); }
button.secondary:hover:not(:disabled) { background: var(--color-hover); }
button:disabled,button.secondary:disabled { background: var(--color-hover); color: var(--color-muted); border-color: var(--color-rule); cursor: not-allowed; }
button[aria-busy="true"] { cursor: progress; }
input,select {
  display: block; min-width: 0; width: 100%; min-height: var(--control); margin: var(--space-xs) 0 var(--space-md);
  padding: var(--space-xs) var(--space-sm); border: 1px solid var(--color-field-edge); border-radius: 0.5rem;
  background: var(--color-field); color: var(--color-ink); font: 400 1rem/1.4 var(--font-body); caret-color: var(--color-accent);
}
input[type="hidden"] { display: none; }
input::placeholder { color: var(--color-muted); opacity: 1; }
input:disabled,select:disabled { background: var(--color-hover); color: var(--color-muted); cursor: not-allowed; }
label { display: block; font-size: 0.875rem; font-weight: 650; }
.field-help { margin-top: -0.5rem; color: var(--color-muted); font-size: 0.8125rem; }
a { color: var(--color-ink); text-underline-offset: .16em; }
a:hover { text-decoration-color: var(--color-accent); }
pre {
  margin: 0 0 var(--space-md); padding: var(--space-sm); max-height: 7rem; overflow: auto; white-space: pre-wrap;
  overflow-wrap: anywhere; border-radius: 0.5rem; background: var(--color-field); color: var(--color-ink);
  font: 0.8125rem/1.5 var(--font-code); font-variant-numeric: tabular-nums;
}
#status:not(:empty),.model-choice:not(:empty),.provider-prompt:not(:empty) { margin-top: var(--space-md); }
.model-choice:not(:empty) { border-top: 1px solid var(--color-rule); padding-top: var(--space-md); }
#status { font-variant-numeric: tabular-nums; }
#status p { margin-bottom: var(--space-xs); }
#error { margin: 0 0 var(--space-md); padding: var(--space-sm) var(--space-md); background: var(--color-fail-well); color: var(--color-fail); border-radius: 0.5rem; }
#error:empty { display: none; }
.ready-details { display: grid; gap: var(--space-sm); margin: var(--space-md) 0 var(--space-lg); }
@media (max-width: 760px) {
  .layout { grid-template-columns: minmax(0,1fr); gap: var(--space-xl); }
  header { min-height: 3.75rem; }
  #setup-progress:not(:empty) { margin-top: var(--space-lg); }
  .rail ol { display: flex; flex-wrap: wrap; gap: var(--space-xs) var(--space-md); }
  .rail li { min-height: 2rem; gap: var(--space-xs); }
  .rail li:not(:last-child)::after { display: none; }
}
@media (max-width: 460px) {
  .provider-controls { grid-template-columns: minmax(0,1fr); }
  .rail li { grid-template-columns: 1.45rem minmax(0,1fr); font-size: .8125rem; }
  .checkpoint { width: 1.45rem; height: 1.45rem; }
}
@media (prefers-reduced-motion: reduce) {
  button:active:not(:disabled),.button:active { transform: none; }
}
`;
