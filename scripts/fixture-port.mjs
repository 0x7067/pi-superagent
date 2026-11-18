// The port this checkout's fixture backend (app/server/fixture.ts) answers on for the app's tests and screenshots.
// Keep the address stable per checkout for build caching. The server stays outside Exact's `fixtures/` directory:
// fixture mode refuses to drive a local Worker whose listening process Exact does not own.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, toNamespacedPath } from "node:path";

/** The fixture's port for the checkout at `root`. */
export const fixturePort = (root) => {
  const app = toNamespacedPath(realpathSync(resolve(root, "app")));
  return 4790 + (parseInt(createHash("sha256").update(app).digest("hex").slice(0, 8), 16) % 1000);
};
