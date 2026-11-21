import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { instanceDirectory } from "../src/session-index.ts";

/**
 * A new version's first request through the Worker asks the instance directory to erase the retired shared instances:
 * the app's shell is an asset that never reaches the Worker, so the ask rides an API request, as the deploy's own check
 * and the app's first read are. Its own file: the ask is made once per isolate.
 */
describe("the first API request of a new version", () => {
  it("arms the instance directory's erasure, a while ahead, and only once", async () => {
    const id = crypto.randomUUID();
    await runInDurableObject(instanceDirectory(env), (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TABLE instances (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL)",
      );
      state.storage.sql.exec("INSERT INTO instances VALUES (?, ?, ?)", id, "owner-subject", 1);
    });
    const alarm = () =>
      runInDurableObject(instanceDirectory(env), (_instance, state) => state.storage.getAlarm());
    expect(await alarm()).toBeNull();

    // The directory's own clock, which its alarm is set by, read where it runs.
    const now = () =>
      runInDurableObject(
        instanceDirectory(env),
        (_instance, state) =>
          state.storage.sql
            .exec<{ now: number }>("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now")
            .one().now,
      );
    const before = await now();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://agent.example/api/identity"),
      env,
      ctx,
    );
    await response.body?.cancel();
    await waitOnExecutionContext(ctx);
    const armed = await alarm();
    // Past the deploy's own check, so a version it rolls back erases nothing.
    const after = await now();
    expect(armed).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(armed).toBeLessThanOrEqual(after + 15 * 60_000);
    expect(await instanceDirectory(env).instanceRetiring(id)).toBe(true);

    // A later request of the same isolate asks nothing again.
    await runInDurableObject(instanceDirectory(env), (_instance, state) =>
      state.storage.deleteAlarm(),
    );
    const again = createExecutionContext();
    await (
      await worker.fetch(new Request("https://agent.example/api/identity"), env, again)
    ).body?.cancel();
    await waitOnExecutionContext(again);
    expect(await alarm()).toBeNull();
  });
});
