import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

async function connect(t, port, workspace) {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/api/workspaces/${workspace}/sessions/repo?username=kim`,
  );
  t.after(() => socket.close());
  const frames = [];
  const first = Promise.withResolvers();
  const calls = new Map();
  socket.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(data);
    frames.push(frame);
    if (frame.type === "session.snapshot") first.resolve();
    if (frame.type === "command.result") calls.get(frame.requestId)?.(frame);
  });
  socket.addEventListener("error", () => first.reject(new Error("Fixture socket did not open")), {
    once: true,
  });
  await first.promise;
  return {
    frames,
    async command(fields) {
      const requestId = crypto.randomUUID();
      const reply = Promise.withResolvers();
      calls.set(requestId, reply.resolve);
      socket.send(JSON.stringify({ ...fields, requestId }));
      const result = await reply.promise;
      calls.delete(requestId);
      return result;
    },
  };
}

test(
  "fixture bots, forks and broadcasts stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const fixture = spawn("bun", ["app/server/fixture.ts"], {
      cwd: resolve(import.meta.dirname, ".."),
      env: { ...process.env, PORT: "0", SUPERAGENT_FIXTURE_SCENARIO: "s-new" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => fixture.kill());
    const lines = createInterface({ input: fixture.stdout });
    t.after(() => lines.close());
    const { value: line } = await lines[Symbol.asyncIterator]().next();
    const ready = /^fixture backend on (\d+)$/u.exec(line ?? "");
    assert.ok(ready, `Fixture did not report its listening port: ${line}`);
    const port = Number(ready[1]);
    const origin = `http://127.0.0.1:${port}`;
    for (const id of ["ws-first", "ws-other"]) {
      // oxlint-disable-next-line eslint/no-restricted-globals -- Exercise only the fixture child process on loopback.
      const response = await fetch(origin + "/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
        signal: t.signal,
      });
      assert.equal(response.status, 200);
    }
    const first = await connect(t, port, "ws-first");
    const peer = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    const named = (client, title) =>
      client.frames.some(
        ({ type, session }) =>
          type === "session.snapshot" &&
          session.conversations.some((conversation) => conversation.title === title),
      );
    const barrier = (client) =>
      client.command({
        type: "conversation.entries",
        conversationId: 1,
        order: "ascending",
        limit: 1,
      });
    const created = await first.command({
      type: "conversation.create",
      name: "First workspace bot",
    });
    assert.equal(created.ok, true);
    assert.equal(created.conversationId, 40);
    await Promise.all([barrier(peer), barrier(other)]);
    assert.equal(named(peer, "First workspace bot"), true, "same-workspace peer missed the bot");
    assert.equal(named(other, "First workspace bot"), false, "another workspace received the bot");
    assert.equal(
      named(await connect(t, port, "ws-other"), "First workspace bot"),
      false,
      "another workspace's snapshot returned the bot",
    );
    const otherCreated = await other.command({
      type: "conversation.create",
      name: "Other workspace bot",
    });
    assert.equal(otherCreated.conversationId, 40, "fixture IDs are local to a workspace");
    const fork = await first.command({
      type: "fork.submit",
      conversationId: 40,
      entryId: 1,
      direction: "First workspace fork",
    });
    assert.equal(fork.ok, true);
    assert.equal(fork.conversationId, 901);
    await Promise.all([barrier(peer), barrier(other)]);
    const sawFork = (client) =>
      client.frames.some(
        ({ type, conversation }) =>
          type === "conversation.created" && conversation?.title === "First workspace fork",
      );
    assert.equal(sawFork(peer), true, "same-workspace peer missed the fork");
    assert.equal(sawFork(other), false, "another workspace received the fork");
    const remove = { type: "conversation.manage", conversationId: 40, action: { kind: "delete" } };
    assert.equal((await other.command(remove)).ok, true);
    const refused = await first.command(remove);
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /forked from this chat/);
  },
);
