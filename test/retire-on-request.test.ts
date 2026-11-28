import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";
import worker from "../src/index.ts";
import { instanceDirectory } from "../src/session-index.ts";

afterEach(async () => {
  await runInDurableObject(instanceDirectory(env), async (_instance, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
});

it("a normal request leaves legacy instance data alone and an operator can select an exact ID", async () => {
  const id = crypto.randomUUID();
  const directory = instanceDirectory(env);
  await runInDurableObject(directory, (_instance, state) => {
    state.storage.sql.exec(
      "CREATE TABLE instances (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    state.storage.sql.exec("INSERT INTO instances VALUES (?, ?, ?)", id, "owner-subject", 1);
  });
  const alarm = () => runInDurableObject(directory, (_instance, state) => state.storage.getAlarm());
  const origin = "https://agent.example";
  const hosted = { ...env, AUTH: "required", ADMIN_TOKEN: "test-reset-admin" };
  const headers = { Authorization: "Bearer test-reset-admin" };
  const normal = await worker.fetch(new Request(origin + "/api/sessions", { headers }), hosted);
  expect(normal.status).toBe(200);
  expect(await alarm()).toBeNull();
  expect(await directory.instanceIds()).toEqual([id]);

  const path = origin + "/api/sessions/retired-instances/";
  expect((await worker.fetch(new Request(path + id, { method: "DELETE" }), hosted)).status).toBe(
    401,
  );
  expect(await alarm()).toBeNull();
  const accepted = await worker.fetch(
    new Request(path + id, { method: "DELETE", headers }),
    hosted,
  );
  expect(accepted.status).toBe(202);
  expect(await alarm()).not.toBeNull();
});
