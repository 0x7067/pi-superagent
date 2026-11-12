// Live probe of the Nimbus sandbox Worker: exec, files, git clone/commit.
// Usage: NIMBUS_ENDPOINT=https://... NIMBUS_JWT_SECRET=... node scripts/nimbus-probe.mjs
import { Nimbus } from "@nimbus-sh/sdk/sandbox";
import { issueNimbusToken } from "@nimbus-sh/sdk/token";

const endpoint = process.env.NIMBUS_ENDPOINT;
const secret = process.env.NIMBUS_JWT_SECRET;
if (!endpoint || !secret) throw new Error("NIMBUS_ENDPOINT and NIMBUS_JWT_SECRET are required");
const id = `probe-${Date.now().toString(36)}`;
const token = await issueNimbusToken({ JWT_SECRET: secret }, { tn: "superagent", sub: "probe" });
const box = Nimbus.connect({ endpoint, token }).sandbox(id, {
  tenant: "superagent",
  subject: "probe",
});
const run = async (command, options) => {
  const started = Date.now();
  const result = await box.exec(command, options);
  console.log(`$ ${command}\n  exit ${result.exitCode} in ${Date.now() - started}ms`);
  for (const line of `${result.stdout}${result.stderr}`.trim().split("\n").slice(-6))
    console.log(`  ${line}`);
  return result;
};
try {
  await run("echo hello && node --version && git --version");
  await run(
    `git clone ${process.env.PROBE_REPO ?? "https://github.com/octocat/Hello-World"} repo`,
    { timeoutMs: 120_000 },
  );
  await box.files.write("/home/user/repo/probe.txt", "probe\n");
  console.log("read back:", JSON.stringify(await box.files.read("/home/user/repo/probe.txt")));
  console.log("stat:", JSON.stringify(await box.files.stat("/home/user/repo/probe.txt")));
  await run(
    "git checkout -b probe-branch && git add -A && git -c user.name=probe -c user.email=probe@example.com commit -m probe && git log --oneline | head -3",
    { cwd: "repo" },
  );
  await run("sleep 5; echo late", { timeoutMs: 1000 });
} finally {
  console.log("destroy:", JSON.stringify(await box.destroy({ reason: "probe done" })));
}
