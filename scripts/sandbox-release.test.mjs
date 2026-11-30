import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readSandboxBuild, sandboxReleaseTag } from "./sandbox-release.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "sandbox-release-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (path, contents) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const worker = "dist-sandboxes/worker";
  const configPath = worker + "/wrangler.json";
  const manifest = {
    name: "test-sandbox",
    main: "index.js",
    no_bundle: true,
    assets: { binding: "ASSETS", directory: "../client" },
    configPath: join(root, "wrangler.sandboxes.jsonc"),
    userConfigPath: join(root, "wrangler.sandboxes.jsonc"),
  };
  write(".wrangler/deploy/config.json", JSON.stringify({ configPath: "../../" + configPath }));
  write(configPath, JSON.stringify(manifest));
  write(worker + "/index.js", "export default 1;");
  write(worker + "/chunk.js", "export const value = 1;");
  write(worker + "/chunk.js.map", '{"version":3,"sources":["src/sandbox/initial.ts"]}');
  write("dist-sandboxes/client/data.bin", Buffer.from([0, 1, 2]));
  write("browser/Dockerfile", "FROM scratch\n");
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  git("init", "--quiet");
  git("add", "browser", "pnpm-lock.yaml");
  git("commit", "-m", "fixture");
  return { root, write, git, manifest, configPath, worker };
}

test("the sandbox release follows the selected bundle, assets, and effective config", async (t) => {
  const { root, write, manifest, configPath, worker } = fixture(t);
  const tag = () => sandboxReleaseTag(readSandboxBuild(root), false);
  const initial = await tag();
  assert.match(initial, /^[0-9a-f]{12}$/);

  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# agent-only dependency change\n");
  write("dist-sandboxes/other-worker/wrangler.json", "{}");
  write(worker + "/.vite/manifest.json", '{"path":"/another/checkout/module.js"}');
  write(
    configPath,
    JSON.stringify({
      ...manifest,
      userConfigPath: "/other/checkout/wrangler.sandboxes.jsonc",
      configPath: "/other/checkout/wrangler.sandboxes.jsonc",
      assets: { directory: "../client", binding: "ASSETS" },
    }),
  );
  assert.equal(await tag(), initial);

  write(worker + "/chunk.js", "export const value = 2;");
  assert.notEqual(await tag(), initial);
  write(worker + "/chunk.js", "export const value = 1;");
  write(worker + "/chunk.js.map", '{"version":3,"sources":["src/sandboxes.ts"]}');
  assert.notEqual(await tag(), initial);
  write(worker + "/chunk.js.map", '{"version":3,"sources":["src/sandbox/initial.ts"]}');
  write("dist-sandboxes/client/data.bin", Buffer.from([0, 1, 3]));
  assert.notEqual(await tag(), initial);
  write("dist-sandboxes/client/data.bin", Buffer.from([0, 1, 2]));
  assert.equal(await tag(), initial);

  write(configPath, JSON.stringify({ ...manifest, limits: { cpu_ms: 1000 } }));
  assert.notEqual(await tag(), initial);
});

test("the image identity is committed for a pinned release and on disk for a local one", async (t) => {
  const { root, write, git } = fixture(t);
  const tag = (pinImages) => sandboxReleaseTag(readSandboxBuild(root), pinImages);
  const initial = await tag(true);
  assert.equal(await tag(false), initial);
  write("browser/Dockerfile", "FROM scratch\n# local edit\n");
  assert.equal(await tag(true), initial);
  const changed = await tag(false);
  assert.notEqual(changed, initial);
  assert.equal(git("diff", "--cached", "--name-only"), "");
  git("add", "browser/Dockerfile");
  git("commit", "-m", "changed image");
  assert.equal(await tag(true), changed);
});

test("hashing refuses an implicit bundle or an output path outside the built sandbox", async (t) => {
  const { root, write, manifest, configPath } = fixture(t);
  write(configPath, JSON.stringify({ ...manifest, no_bundle: false }));
  assert.throws(() => readSandboxBuild(root), /no_bundle/);
  write(configPath, JSON.stringify({ ...manifest, assets: { directory: "../../browser" } }));
  assert.throws(() => readSandboxBuild(root), /assets.*dist-sandboxes/);
  write(
    ".wrangler/deploy/config.json",
    JSON.stringify({ configPath: "../../dist/worker/wrangler.json" }),
  );
  assert.throws(() => readSandboxBuild(root), /dist-sandboxes/);
});
