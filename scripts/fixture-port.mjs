// The port this checkout's fixture backend (app/server/fixture.ts) answers on for the app's tests and screenshots.
// It is Exact's own rule for a checkout's fixture (`fixtureBackendSelection` in .exact/js/bake/src/typescript.mjs):
// 4790 plus a hash of the app directory's path. Two checkouts on one machine get two ports, so their runs never meet
// on one fixture, and each checkout keeps one port, so its build stays cached between runs.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, toNamespacedPath } from "node:path";

/** The fixture's port for the checkout at `root`. */
export const fixturePort = (root) => {
  const app = toNamespacedPath(realpathSync(resolve(root, "app")));
  return 4790 + (parseInt(createHash("sha256").update(app).digest("hex").slice(0, 8), 16) % 1000);
};
