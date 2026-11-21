import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index.ts";

it("only an admin bearer can reset the exact served repository with an idempotency key", async () => {
  const repo = "acme/agent";
  const requestId = crypto.randomUUID();
  const calls: { name: string; id: string }[] = [];
  const hosted = {
    ...env,
    AUTH: "required",
    ADMIN_TOKEN: "test-reset-admin",
    GITHUB_REPO: repo,
    SESSIONS: {
      getByName: (name: string) => ({
        resetRepository(id: string) {
          calls.push({ name, id });
          return Promise.resolve(true);
        },
      }),
    } as unknown as Env["SESSIONS"],
  };
  const request = (body: object, token?: string, query = "") =>
    new Request(`https://agent.example/api/sessions/repo/reset${query}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    });

  const reset = { repository: repo, requestId };
  expect((await worker.fetch(request(reset), hosted)).status).toBe(401);
  expect(
    (await worker.fetch(request(reset, undefined, "?token=test-reset-admin"), hosted)).status,
  ).toBe(403);
  expect(
    (
      await worker.fetch(
        request({ ...reset, repository: "acme/other" }, "test-reset-admin"),
        hosted,
      )
    ).status,
  ).toBe(400);
  expect(
    (await worker.fetch(request({ ...reset, requestId: "" }, "test-reset-admin"), hosted)).status,
  ).toBe(400);
  expect(calls).toEqual([]);
  const accepted = await worker.fetch(request(reset, "test-reset-admin"), hosted);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ reset: true });
  expect(calls).toEqual([{ name: "repo:acme/agent", id: requestId }]);
});
