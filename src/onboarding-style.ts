// Latin display subset of app/assets/Geist-SemiBold.ttf, licensed under app/assets/Geist-OFL.txt.
import displayFace from "./onboarding-geist.woff2?inline";

export const onboardingStyle = `
@font-face {
  font-family: "Geist Display";
  src: url("${displayFace}") format("woff2");
  font-weight: 600;
  font-display: swap;
}

:root {
  color-scheme: light dark;
  font: 16px/1.5 system-ui, sans-serif;
  --back: #f2f6f7;
  --panel: #ffffff;
  --field: #f3f7f7;
  --line: #cbdcdf;
  --text: #10272d;
  --muted: #425b60;
  --blue: #08675d;
  --on-accent: #ffffff;
  --selection: #c5ebe1;
  --hero: #dcefeb;
  --hero-line: #a0cec6;
  --hero-rule: #7bb6ad;
  --tint: #e5f4f0;
  --error: #872938;
  --error-back: #fbedef;
}
@media (prefers-color-scheme: dark) {
  :root {
    --back: #101b1f;
    --panel: #17262b;
    --field: #112125;
    --line: #3f565a;
    --text: #edf7f5;
    --muted: #b1cbca;
    --blue: #86e3d1;
    --on-accent: #0d2927;
    --selection: #254e47;
    --hero: #193934;
    --hero-line: #3f6b62;
    --hero-rule: #507b70;
    --tint: #22413d;
    --error: #ffb3ba;
    --error-back: #3a262b;
  }
}

* { box-sizing: border-box; }
::selection { background: var(--selection); color: var(--text); }
body { margin: 0; background: var(--back); color: var(--text); }
main {
  width: min(100% - 3rem, 68rem);
  margin: 0 auto;
  padding: clamp(1.5rem, 5vh, 3.25rem) 0 4rem;
}
header { margin-bottom: clamp(1.75rem, 4vw, 2.75rem); }
.brand {
  display: inline-flex; align-items: center; gap: .7rem; min-height: 44px;
  color: var(--text); text-decoration: none; font-size: .94rem; font-weight: 650;
}
.mark {
  background: var(--text); color: var(--back); border-radius: 10px;
  width: 36px; height: 36px; display: grid; place-items: center;
  font: 600 1.2rem/1 "Geist Display", system-ui, sans-serif;
}
.hero {
  position: relative; isolation: isolate; overflow: hidden;
  display: flex; align-items: end; justify-content: space-between; gap: 2rem;
  min-height: 14rem; padding: clamp(1.5rem, 4vw, 2.75rem);
  background: var(--hero); border-radius: 16px;
}
.hero::before, .hero::after {
  position: absolute; z-index: -1; pointer-events: none; content: "";
  width: min(53%, 32rem); height: 130%; right: -7%;
  border: 1px solid var(--hero-line); border-radius: 54% 0 0 43%;
  transform: rotate(-13deg); transform-origin: center;
}
.hero::before { top: -65%; }
.hero::after { top: -47%; right: -12%; border-color: var(--hero-rule); }
body[data-screen="setup"] .hero { min-height: 7.625rem; padding-block: clamp(1.25rem, 3vw, 2rem); }
h1 {
  margin: 0; font: 600 clamp(2.8rem, 7vw, 5rem)/.99 "Geist Display", system-ui, sans-serif;
  letter-spacing: -.04em; text-wrap: balance;
}
body[data-screen="setup"] h1 { font-size: clamp(2.2rem, 5vw, 3.5rem); }
.hero p { margin: 1rem 0 0; max-width: 44ch; }
#hero-actions { flex: none; }
#hero-actions:empty { display: none; }

#content { margin-top: clamp(1.75rem, 4vw, 2.5rem); }
h2 { font: 600 1.65rem/1.12 "Geist Display", system-ui, sans-serif; letter-spacing: -.025em; margin: 0 0 .75rem; }
p { line-height: 1.55; margin: 0 0 1rem; max-width: 65ch; color: var(--muted); }

.directory { padding: 0; }
ul { margin: 0; padding: 0; list-style: none; }
.directory ul { border-top: 1px solid var(--line); }
.row {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center;
  min-height: 70px; gap: .9rem; padding: .65rem .85rem;
  color: var(--text); text-decoration: none; font-weight: 600;
  border-bottom: 1px solid var(--line);
}
.row:hover { background: var(--tint); }
.row-label { min-width: 0; overflow-wrap: anywhere; }
.row::before {
  content: ""; width: 25px; height: 20px; border: 1px solid var(--hero-rule);
  border-radius: 4px; background: var(--tint);
  box-shadow: inset 0 5px 0 var(--hero-line);
}
.row::after {
  content: ""; width: .48rem; height: .48rem; margin-right: .3rem;
  border-top: 1px solid var(--muted); border-right: 1px solid var(--muted); transform: rotate(45deg);
}

.wizard { display: grid; grid-template-columns: minmax(11.5rem, 1fr) minmax(0, 2.7fr); align-items: start; gap: clamp(1.5rem, 5vw, 4rem); }
.rail { min-width: 0; }
.rail ol {
  margin: 0; padding: 0; list-style: none;
  display: grid; gap: .55rem; color: var(--muted); font-size: .9375rem;
}
.rail li { position: relative; display: flex; align-items: center; gap: .8rem; min-height: 40px; }
.rail li::before {
  content: ""; width: .74rem; height: .74rem; flex: none; border-radius: 50%;
  border: 1px solid var(--hero-rule); box-shadow: 0 0 0 3px var(--back);
}
.rail li:not(:last-child)::after {
  content: ""; position: absolute; z-index: -1; top: 50%; left: .345rem;
  width: 1px; height: calc(100% + .55rem); background: var(--line);
}
.rail [aria-current] { color: var(--text); font-weight: 700; }
.rail [aria-current]::before, .rail [data-complete]::before { background: var(--blue); border-color: var(--blue); }
.connection {
  margin: 1.5rem 0 0; padding: 1rem 0 0; border-top: 1px solid var(--line);
  font-size: .9375rem;
}
dt { color: var(--muted); font-size: .875rem; }
dd { margin: 0; color: var(--text); font-weight: 600; overflow-wrap: anywhere; }
.connection dd { margin-top: .3rem; }
.panel {
  min-width: 0; padding: clamp(1.25rem, 4vw, 2.15rem);
  background: var(--panel); border: 1px solid var(--line); border-radius: 16px;
}
.panel > :last-child { margin-bottom: 0; }
.panel > p + label, .panel > label + button { margin-top: 1.3rem; }
fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
.provider-controls { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)) auto; align-items: end; column-gap: 1rem; }
.provider-controls button { justify-self: start; margin-bottom: 1rem; }

button,.button {
  appearance: none; display: inline-flex; align-items: center; justify-content: center;
  min-height: 46px; padding: .6rem 1.125rem; border: 1px solid transparent; border-radius: 9px;
  font: inherit; font-size: .9375rem; font-weight: 650;
  background: var(--blue); color: var(--on-accent); text-decoration: none; cursor: pointer;
}
button:hover:not(:disabled),.button:hover { filter: brightness(.92); }
@media (prefers-color-scheme: dark) {
  button:hover:not(:disabled),.button:hover { filter: brightness(1.12); }
}
button:disabled { opacity: .6; cursor: wait; }
button.secondary { background: transparent; color: var(--text); border-color: var(--line); }
input,select {
  display: block; width: 100%; min-width: 0; min-height: 46px; padding: .55rem .7rem;
  margin: .45rem 0 1rem; background: var(--field); color: var(--text);
  border: 1px solid var(--line); border-radius: 8px; font: 400 1rem/1.4 system-ui, sans-serif;
  caret-color: var(--blue);
}
input[type="hidden"] { display: none; }
input::placeholder { color: var(--muted); opacity: 1; }
label { display: block; font-size: .9375rem; font-weight: 650; }
a { color: var(--blue); text-underline-offset: .17em; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
pre {
  margin: 0 0 1rem; padding: .85rem; max-height: 6.25rem; overflow: auto;
  white-space: pre-wrap; overflow-wrap: anywhere;
  background: var(--field); border: 1px solid var(--line); border-radius: 8px; font-size: .8125rem;
}
#status:not(:empty), .model-choice:not(:empty), .provider-prompt:not(:empty) { margin-top: 1.35rem; }
.model-choice:not(:empty) { border-top: 1px solid var(--line); padding-top: 1.25rem; }
#status p { margin-bottom: .5rem; }
#status p:only-child { font-size: .875rem; }
#error { margin: 1rem 0 0; padding: .75rem 1rem; color: var(--error); background: var(--error-back); border-radius: 8px; }
#error:empty { display: none; }

.ready-mark {
  display: grid; place-items: center; width: 2.8rem; height: 2.8rem; margin-bottom: 1.1rem;
  border-radius: 50%; background: var(--tint); color: var(--blue);
  animation: settle .45s cubic-bezier(.19,1,.22,1) both;
}
.ready-mark::after { content: ""; width: .75rem; height: .43rem; border: solid currentColor; border-width: 0 0 2px 2px; transform: translateY(-2px) rotate(-45deg); }
.ready-details { display: grid; gap: .8rem; margin: 1rem 0 1.25rem; }
@keyframes settle { from { clip-path: inset(15% round 50%); } to { clip-path: inset(0 round 50%); } }
@media (prefers-reduced-motion: reduce) { .ready-mark { animation: none; } }

@media (max-width: 740px) {
  main { width: calc(100% - 2rem); padding-top: 1rem; }
  header { margin-bottom: 1.25rem; }
  .hero { min-height: 0; align-items: start; flex-direction: column; gap: 1.15rem; }
  .hero p { margin-top: .8rem; }
  .hero::before { right: -32%; width: 76%; }
  .hero::after { right: -40%; width: 84%; }
  .wizard { grid-template-columns: minmax(0,1fr); gap: 1rem; }
  .rail ol { grid-template-columns: repeat(3,minmax(0,1fr)); gap: .25rem; }
  .rail li { gap: .35rem; font-size: .8125rem; }
  .rail li:not(:last-child)::after { display:none; }
  .connection { margin: .4rem 0 0; padding-top: .6rem; }
  .provider-controls { grid-template-columns: minmax(0,1fr); }
  .provider-controls button { margin-bottom: 0; }
  .row { min-height: 62px; padding-inline: .5rem; }
}
@media (max-width: 355px) {
  .rail ol { column-gap: .4rem; }
  .rail li { gap: .25rem; font-size: .75rem; }
}
@media (forced-colors: active) {
  .hero::before,.hero::after { display: none; }
  .rail li::before { forced-color-adjust: none; }
}
`;
