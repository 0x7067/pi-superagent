// The port this checkout's fixture backend (app/server/fixture.ts) answers on for the app's tests and screenshots.
// Keep the address stable per checkout for build caching. The server stays outside Exact's `fixtures/` directory:
// fixture mode refuses to drive a local Worker whose listening process Exact does not own. Start at a stable port
// and skip occupied ones within 10000-19999, below the 20000-47999 of Exact's browser profiles.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer } from "node:net";
import { resolve, toNamespacedPath } from "node:path";

const FIRST_PORT = 10_000;
const PORT_COUNT = 10_000;

function canListen(port) {
  return new Promise((answer, reject) => {
    const probe = createServer((socket) => socket.destroy());
    probe.once("error", (error) => {
      if (error.code === "EADDRINUSE") answer(false);
      else reject(error);
    });
    probe.listen(port, "127.0.0.1", () => probe.close(() => answer(true)));
  });
}

/** The preferred fixture port for the given checkout. */
export function fixturePort(root) {
  const app = toNamespacedPath(realpathSync(resolve(root, "app")));
  const hash = parseInt(createHash("sha256").update(app).digest("hex").slice(0, 8), 16);
  return FIRST_PORT + (hash % PORT_COUNT);
}

/** Distinguish a foreign listener from an earlier fixture by probing only while holding the port's lock. */
export async function withFixturePort(preferred, lock, run) {
  const occupied = Symbol("occupied fixture port");
  for (let offset = 0; offset < PORT_COUNT; offset++) {
    const port = FIRST_PORT + ((preferred - FIRST_PORT + offset) % PORT_COUNT);
    const result = await lock(port, async () => ((await canListen(port)) ? run(port) : occupied));
    if (result !== occupied) return result;
  }
  throw new Error("No free loopback port in the Exact fixture port range");
}
