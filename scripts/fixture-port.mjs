// The port this checkout's fixture backend (app/server/fixture.ts) answers on for the app's tests and screenshots.
// Keep the address stable per checkout for build caching. The server stays outside Exact's `fixtures/` directory:
// fixture mode refuses to drive a local Worker whose listening process Exact does not own. The port is one of
// 10000-19999: ten thousand keep a machine's worktrees apart, below the 20000-47999 of Exact's browser profiles.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, toNamespacedPath } from "node:path";

/** The fixture's port for the checkout at `root`. */
export const fixturePort = (root) => {
  const app = toNamespacedPath(realpathSync(resolve(root, "app")));
  return 10000 + (parseInt(createHash("sha256").update(app).digest("hex").slice(0, 8), 16) % 10000);
};
