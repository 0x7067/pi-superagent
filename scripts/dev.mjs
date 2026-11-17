// `pnpm dev`: the local agent (vite.config.ts, env.verify) and the sandbox Worker it binds by `script_name`
// (vite.sandboxes.config.ts, pi-superagent-sandboxes-verify). The two dev servers find each other through Miniflare's
// dev registry. Either one exiting stops the other.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const vite = resolve("node_modules/.bin/vite");
const children = [
  // The sandboxes take any free port: the agent reaches them through the registry, not a URL.
  spawn(vite, ["-c", "vite.sandboxes.config.ts", "--port", "0"], { stdio: "inherit" }),
  // Arguments after `pnpm dev`, such as `--port 5199 --strictPort`, are the agent's.
  spawn(
    resolve("node_modules/.bin/portless"),
    ["run", "--name", "pi-superagent", vite, ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        PORTLESS_PORT: process.env.PORTLESS_PORT ?? "1355",
        PORTLESS_HTTPS: process.env.PORTLESS_HTTPS ?? "0",
      },
    },
  ),
];

let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  process.exitCode = code ?? 0;
};
for (const child of children) child.on("exit", (code) => stop(code));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(0));
