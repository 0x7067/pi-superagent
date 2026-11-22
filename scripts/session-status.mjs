// Prints what the repository's session runs and holds: the commit its own code runs and its live tasks, by kind and
// status. Usage: node scripts/session-status.mjs        AGENT_URL (default production) and a token:
// PI_SUPERAGENT_TOKEN (a device token) or ADMIN_TOKEN.
import { pathToFileURL } from "node:url";

export const PRODUCTION_URL = "https://pi-superagent.pedroguimaraes.workers.dev";

/** The session's first snapshot over its socket, as the web app gets it. */
export async function sessionSnapshot(base, token, timeoutMs = 20_000) {
  const url = `${base}/api/sessions/repo?username=status&token=${encodeURIComponent(token)}`;
  const socket = new WebSocket(url.replace(/^http/, "ws"));
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no session snapshot")), timeoutMs);
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message.type !== "session.snapshot") return;
        clearTimeout(timer);
        resolve(message.session);
      });
      socket.addEventListener("close", (event) => {
        clearTimeout(timer);
        // A refused handshake reaches a WebSocket only as 1006, without the server's answer: ask again over HTTP, where
        // the Worker says why, such as a device that was signed out.
        void refusal(url).then(
          (why) => reject(new Error(why ?? `session socket closed: ${event.code} ${event.reason}`)),
          () => reject(new Error(`session socket closed: ${event.code} ${event.reason}`)),
        );
      });
    });
  } finally {
    socket.close();
  }
}

/** Why the session's endpoint refuses `url`, from its HTTP status and error; undefined when it does not refuse. */
async function refusal(url) {
  const response = await fetch(url, { redirect: "manual" });
  if (response.ok || response.status === 426) return undefined;
  const body = await response.text();
  let error = body.slice(0, 200);
  try {
    error = JSON.parse(body).error ?? error;
  } catch {}
  return `session refused: ${response.status} ${error}`.trim();
}

/** The token a script reads the session with, or a failure naming both. */
export function sessionToken() {
  const token = process.env.PI_SUPERAGENT_TOKEN || process.env.ADMIN_TOKEN;
  if (!token) throw new Error("set PI_SUPERAGENT_TOKEN (a device token) or ADMIN_TOKEN");
  return token;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.env.AGENT_URL || PRODUCTION_URL;
  const session = await sessionSnapshot(base, sessionToken());
  const tasks = Object.values(session.activity?.tasks ?? {});
  console.log(
    `session runs ${session.version ?? "a version it does not report (code older than session-status)"}`,
  );
  const counts = new Map();
  for (const task of tasks) {
    const key = `${task.kind} ${task.state?.status ?? "?"}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  console.log(`tasks: ${[...counts].map(([key, n]) => `${n}× ${key}`).join(", ") || "none"}`);
  // A closed WebSocket can keep Node's event loop alive.
  process.exit(0);
}
