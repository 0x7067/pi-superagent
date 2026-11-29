import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { MAX_CLIENT_FRAME_CHARACTERS, parseServerEventEnvelope } from "../src/protocol.ts";

async function connect(t, port, workspace, username = "kim") {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/api/workspaces/${workspace}/sessions/repo?username=${username}`,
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
    close() {
      socket.close();
    },
    send(fields) {
      socket.send(JSON.stringify(fields));
    },
    sendRaw(frame) {
      socket.send(frame);
    },
    closed: new Promise((resolve) => socket.addEventListener("close", resolve, { once: true })),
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

async function startFixture(t, scenario) {
  const fixture = spawn("bun", ["app/server/fixture.ts"], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, PORT: "0", SUPERAGENT_FIXTURE_SCENARIO: scenario },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => fixture.kill());
  const lines = createInterface({ input: fixture.stdout });
  t.after(() => lines.close());
  const { value: line } = await lines[Symbol.asyncIterator]().next();
  const ready = /^fixture backend on (\d+)$/u.exec(line ?? "");
  assert.ok(ready, `Fixture did not report its listening port: ${line}`);
  const port = Number(ready[1]);
  return port;
}

function request(t, port, path, options) {
  // oxlint-disable-next-line eslint/no-restricted-globals -- Exercise only the fixture child process on loopback.
  return fetch(`http://127.0.0.1:${port}${path}`, { ...options, signal: t.signal });
}

async function createWorkspace(t, port, id) {
  const response = await request(t, port, "/api/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  assert.equal(response.status, 200);
}

test(
  "fixture bots, forks and broadcasts stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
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

test(
  "fixture drafts follow the signed-in person within one workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const draft = {
      text: "Finish the deployment notes",
      quoteAuthor: "Main",
      quoteText: "What is left?",
      conversationId: 1,
      images: [],
    };
    const first = await connect(t, port, "ws-first");
    const restoredDraft = async (workspace, username) =>
      (await connect(t, port, workspace, username)).frames.find(
        ({ type }) => type === "session.snapshot",
      )?.session.draft;

    assert.equal((await first.command({ type: "draft.save", draft })).ok, true);
    assert.deepEqual(await restoredDraft("ws-first"), draft);
    assert.equal(await restoredDraft("ws-first", "lee"), undefined);
    assert.equal(await restoredDraft("ws-other"), undefined);

    const other = await connect(t, port, "ws-other");
    const otherDraft = { ...draft, text: "Plan the trip" };
    assert.equal((await other.command({ type: "draft.save", draft: otherDraft })).ok, true);
    assert.equal((await first.command({ type: "draft.clear", conversationId: 2 })).ok, true);
    assert.deepEqual(await restoredDraft("ws-first"), draft);
    assert.equal((await first.command({ type: "draft.clear", conversationId: 1 })).ok, true);
    assert.equal(await restoredDraft("ws-first"), undefined);
    assert.deepEqual(await restoredDraft("ws-other"), otherDraft);

    const empty = { ...otherDraft, text: "", quoteAuthor: "", quoteText: "" };
    assert.equal((await other.command({ type: "draft.save", draft: empty })).ok, true);
    assert.equal(await restoredDraft("ws-other"), undefined);
  },
);

test(
  "fixture libraries and their page grants stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-embed");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const first = await connect(t, port, "ws-first");
    const peer = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    const itemId = "p50";
    const grant = () => ({ type: "library.grant", itemId });
    const firstGrant = await first.command(grant());
    const otherGrant = await other.command(grant());
    assert.equal(firstGrant.ok, true);
    assert.equal(otherGrant.ok, true);
    for (const path of [firstGrant.grant, otherGrant.grant]) {
      const response = await request(t, port, path);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Launch checklist/);
    }

    const firstGrantInOtherWorkspace = firstGrant.grant.replace("/w-ws-first/", "/w-ws-other/");
    assert.notEqual(firstGrantInOtherWorkspace, firstGrant.grant);
    assert.equal((await request(t, port, firstGrantInOtherWorkspace)).status, 404);

    assert.equal(
      (await first.command({ type: "library.manage", itemId, action: "remove" })).ok,
      true,
    );
    assert.equal((await peer.command(grant())).ok, false);
    assert.equal((await other.command(grant())).ok, true, "another workspace lost its page");
    assert.equal(
      peer.frames.some(({ type }) => type === "session.library"),
      true,
    );
    assert.equal(
      other.frames.some(({ type }) => type === "session.library"),
      false,
    );
    assert.equal((await request(t, port, firstGrant.grant)).status, 404);
    assert.equal((await request(t, port, otherGrant.grant)).status, 200);
    assert.equal(
      (await request(t, port, "/api/workspaces/ws-other/pages/p50", { redirect: "manual" })).status,
      303,
    );
  },
);

test(
  "creating a workspace after deletion always opens a fresh workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    const create = async () => {
      const response = await request(t, port, "/api/workspaces", { method: "POST" });
      assert.equal(response.status, 200);
      return (await response.json()).workspace.id;
    };
    const first = await create();
    const middle = await create();
    const newest = await create();
    const removed = await request(t, port, `/api/workspaces/${middle}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    const next = await create();
    assert.ok(![first, middle, newest].includes(next), "new workspace reused an earlier address");
    const listed = await request(t, port, "/api/workspaces");
    assert.deepEqual(
      (await listed.json()).workspaces.map(({ id }) => id),
      [next, newest, first],
    );
  },
);

test(
  "deleting a fixture workspace clears its settings and apps and closes its connections",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-deleted");
    await createWorkspace(t, port, "ws-kept");
    const deleted = await connect(t, port, "ws-deleted");
    const kept = await connect(t, port, "ws-kept");
    const settings = (workspace, resource, body) =>
      request(
        t,
        port,
        `/api/workspaces/${workspace}/${resource}`,
        body === undefined
          ? undefined
          : {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      );
    const text = "record: true";
    assert.equal((await settings("ws-deleted", "config", { text })).status, 200);
    assert.equal((await settings("ws-deleted", "spend", { usd: 50 })).status, 200);
    assert.equal((await settings("ws-kept", "spend", { usd: 80 })).status, 200);
    const enableSlack = (workspace) =>
      request(t, port, `/api/workspaces/${workspace}/apps/slack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signingSecret: "fixture-signing-secret" }),
      });
    const slackIsConfigured = async (workspace) => {
      const response = await request(t, port, `/api/workspaces/${workspace}/apps`);
      assert.equal(response.status, 200);
      return (await response.json()).slack.configured;
    };
    for (const workspace of ["ws-deleted", "ws-kept"]) {
      assert.equal((await enableSlack(workspace)).status, 200);
      assert.equal(await slackIsConfigured(workspace), true);
    }
    const deletion = await request(t, port, "/api/workspaces/ws-deleted", { method: "DELETE" });
    assert.equal(deletion.status, 200);
    assert.equal((await settings("ws-deleted", "config")).status, 404);
    await createWorkspace(t, port, "ws-deleted");
    assert.equal((await (await settings("ws-deleted", "config")).json()).override, undefined);
    assert.equal((await (await settings("ws-deleted", "spend")).json()).poolUsd, undefined);
    assert.equal((await (await settings("ws-kept", "spend")).json()).poolUsd, 80);
    assert.equal(await slackIsConfigured("ws-deleted"), false);
    assert.equal(await slackIsConfigured("ws-kept"), true);
    const closed = await deleted.closed;
    assert.equal(closed.code, 1000);
    assert.equal(closed.reason, "This workspace was deleted");
    assert.equal(
      (
        await kept.command({
          type: "conversation.entries",
          conversationId: 1,
          order: "ascending",
          limit: 1,
        })
      ).ok,
      true,
    );
  },
);

test(
  "fixture schedule and webhook changes stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-details");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const first = await connect(t, port, "ws-first");
    const peer = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    const barrier = {
      type: "conversation.entries",
      conversationId: 1,
      order: "ascending",
      limit: 1,
    };
    const pause = await first.command({ type: "schedule.pause", scheduleId: "sch1" });
    assert.equal(pause.ok, true);
    await Promise.all([peer.command(barrier), other.command(barrier)]);
    const sawPause = (client) =>
      client.frames.some(({ type, scheduled, session }) =>
        (type === "session.scheduled" ? scheduled : session?.scheduled)?.some(
          ({ id, paused }) => id === "sch1" && paused,
        ),
      );
    assert.equal(sawPause(peer), true);
    assert.equal(sawPause(other), false, "another workspace received the schedule change");
    assert.equal(sawPause(await connect(t, port, "ws-other")), false);

    const hooks = async (workspace) => {
      const response = await request(t, port, `/api/workspaces/${workspace}/triggers`);
      assert.equal(response.status, 200);
      return (await response.json()).triggers;
    };
    const [hook] = await hooks("ws-first");
    assert.ok(hook);
    const [otherHook] = await hooks("ws-other");
    assert.equal(otherHook.id, hook.id);
    assert.equal(new URL(hook.url).pathname, `/api/hooks/${hook.id}`);
    assert.equal(new URL(hook.url).searchParams.get("workspace"), "ws-first");
    assert.equal(new URL(otherHook.url).searchParams.get("workspace"), "ws-other");
    const deleted = await request(t, port, `/api/workspaces/ws-first/triggers/${hook.id}`, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await hooks("ws-first"), []);
    assert.equal((await hooks("ws-other"))[0].id, hook.id);
  },
);

test(
  "fixture approval rules and decisions stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-approvals");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const first = await connect(t, port, "ws-first");
    const peer = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    const rules = { type: "approval.rules" };
    const changed = await first.command({
      ...rules,
      change: { action: "add", effect: "ask", when: "Before posting", tool: "github" },
    });
    assert.equal(changed.ok, true);
    assert.equal((await peer.command(rules)).rules.rules.length, 1);
    assert.deepEqual((await other.command(rules)).rules.rules, []);
    const declined = await first.command({ type: "approval.decide", taskId: 31, decision: "deny" });
    assert.equal(declined.ok, true);
    await Promise.all([peer.command(rules), other.command(rules)]);
    const lastActivity = (client) =>
      client.frames
        .flatMap(({ type, activity, session }) =>
          type === "session.activity" ? [activity] : session?.activity ? [session.activity] : [],
        )
        .at(-1);
    assert.equal(lastActivity(peer).tasks["31"], undefined);
    assert.deepEqual(lastActivity(peer).tasks["30"].state.on, [32]);
    assert.ok(lastActivity(other).tasks["31"]);
    assert.equal(
      other.frames.some(({ type }) => type === "session.activity"),
      false,
    );
    const reconnected = await connect(t, port, "ws-other");
    assert.ok(lastActivity(reconnected).tasks["31"]);
    const finalDecision = await first.command({
      type: "approval.decide",
      taskId: 32,
      decision: "deny",
    });
    assert.equal(finalDecision.ok, true);
    await peer.command(rules);
    assert.deepEqual(lastActivity(peer).tasks, {});
    assert.deepEqual(lastActivity(await connect(t, port, "ws-first")).tasks, {});
    assert.ok(lastActivity(reconnected).tasks["31"]);
  },
);

test(
  "fixture approval rules retain their conditions and use the Worker mutation contract",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-rules");
    const client = await connect(t, port, "ws-rules");
    const change = {
      action: "add",
      effect: "ask",
      when: "Before sending the review",
      tool: "message",
      operation: "review",
      target: "design",
      contains: "draft",
    };
    const added = await client.command({ type: "approval.rules", change });
    assert.equal(added.ok, true);
    assert.deepEqual(added.rules.rules, [
      {
        id: "1",
        effect: change.effect,
        when: change.when,
        tool: change.tool,
        operation: change.operation,
        target: change.target,
        contains: change.contains,
      },
    ]);
    const repeated = await client.command({ type: "approval.rules", change });
    assert.deepEqual(repeated.rules, added.rules);
    const refused = await client.command({
      type: "approval.rules",
      change: { action: "remove", id: "absent" },
      confirmed: true,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, "refused");
    const unconfirmed = await client.command({
      type: "approval.rules",
      change: { ...change, effect: "allow" },
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.error.code, "confirm");
    assert.deepEqual((await client.command({ type: "approval.rules" })).rules, added.rules);
  },
);

test("a fixture computer reset belongs to its workspace", { timeout: 10_000 }, async (t) => {
  const port = await startFixture(t, "s-machine-full");
  await createWorkspace(t, port, "ws-first");
  await createWorkspace(t, port, "ws-other");
  const diskUsed = async (workspace) => {
    const response = await request(t, port, `/api/workspaces/${workspace}/machine`);
    assert.equal(response.status, 200);
    return (await response.json()).disk.used;
  };
  const original = await diskUsed("ws-first");
  assert.equal(await diskUsed("ws-other"), original);
  const reset = await request(t, port, "/api/workspaces/ws-first/machine/reset", {
    method: "POST",
  });
  assert.equal(reset.status, 200);
  assert.ok((await diskUsed("ws-first")) < original);
  assert.equal(await diskUsed("ws-other"), original);
});

test("a fixture browser recording belongs to its workspace", { timeout: 10_000 }, async (t) => {
  const port = await startFixture(t, "s-details");
  await createWorkspace(t, port, "ws-first");
  await createWorkspace(t, port, "ws-other");
  const computer = (workspace, path, body) =>
    request(
      t,
      port,
      `/api/workspaces/${workspace}/computer/${path}`,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
  const record = await computer("ws-first", "record", { chat: 40 });
  assert.equal(record.status, 200);
  const { startedAt } = await record.json();
  const recording = async (workspace) =>
    (await (await computer(workspace, "status")).json()).recording;
  assert.equal((await recording("ws-first")).bot, 40);
  assert.equal(await recording("ws-other"), undefined);
  const stop = { chat: 40, startedAt, description: "Record the test flow" };
  assert.equal((await computer("ws-other", "record/stop", stop)).status, 404);
  assert.equal((await computer("ws-first", "record/stop", stop)).status, 200);
  assert.equal(await recording("ws-first"), undefined);
});

test(
  "fixture voice notes reach only connections in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const first = await connect(t, port, "ws-first");
    const peer = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    const submitted = await request(
      t,
      port,
      "/api/workspaces/ws-first/voice-notes?conversationId=1&requestId=fixture-note",
      { method: "POST", headers: { "content-type": "audio/wav" }, body: new Uint8Array([1, 2, 3]) },
    );
    assert.equal(submitted.status, 200);
    const barrier = {
      type: "conversation.entries",
      conversationId: 1,
      order: "ascending",
      limit: 1,
    };
    await Promise.all([first.command(barrier), peer.command(barrier), other.command(barrier)]);
    const heardNote = (client) =>
      client.frames.some(
        ({ type, ops }) =>
          type === "conversation.ops" && ops.some((op) => op[4]?.some(({ data }) => data.voice)),
      );
    assert.equal(heardNote(first), true);
    assert.equal(heardNote(peer), true);
    assert.equal(heardNote(other), false);
  },
);

test("the many-bot fixture uses the workspace chat rules", { timeout: 10_000 }, async (t) => {
  const port = await startFixture(t, "s-many");
  await createWorkspace(t, port, "ws-first");
  await createWorkspace(t, port, "ws-other");
  const first = await connect(t, port, "ws-first");
  const peer = await connect(t, port, "ws-first");
  const other = await connect(t, port, "ws-other");
  const conversationId = 17;
  const row = (client) =>
    client.frames
      .filter(({ type }) => type === "session.snapshot")
      .at(-1)
      .session.conversations.find(({ id }) => id === conversationId);
  const originalName = row(other).title;
  const renamed = await first.command({
    type: "conversation.manage",
    conversationId,
    action: { kind: "rename", title: "Private workspace audit" },
  });
  assert.equal(renamed.ok, true);
  const barrier = { type: "conversation.entries", conversationId: 1, order: "ascending", limit: 1 };
  await Promise.all([peer.command(barrier), other.command(barrier)]);
  assert.equal(row(peer).title, "Private workspace audit");
  assert.equal(row(other).title, originalName);
  assert.equal(row(await connect(t, port, "ws-other")).title, originalName);
  const fork = await first.command({
    type: "fork.submit",
    conversationId,
    entryId: 1,
    direction: "Keep an audit branch",
  });
  assert.equal(fork.ok, true);
  const deletion = await first.command({
    type: "conversation.manage",
    conversationId,
    action: { kind: "delete" },
  });
  assert.equal(deletion.ok, false);
  assert.match(deletion.error.message, /forked from this chat/);
});

test(
  "the first fixture connection in each workspace gets its own transcript",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-gap");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const barrier = {
      type: "conversation.entries",
      conversationId: 1,
      order: "ascending",
      limit: 1,
    };
    const entryIds = async (workspace) => {
      const client = await connect(t, port, workspace);
      await client.command(barrier);
      return client.frames
        .find(({ type }) => type === "conversation.view")
        .view.entries.map(({ id }) => id);
    };
    assert.deepEqual(await entryIds("ws-first"), [2, 3]);
    assert.deepEqual(await entryIds("ws-other"), [2, 3]);
    assert.deepEqual(await entryIds("ws-first"), [20, 21]);
  },
);

test(
  "a held fixture history reply only follows the reconnect in its workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-page-lost");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const barrier = {
      type: "conversation.entries",
      conversationId: 1,
      order: "ascending",
      limit: 1,
    };
    const hold = async (client, id) => {
      client.send({ ...barrier, requestId: id, limit: 2 });
      await client.command(barrier);
    };
    const saw = (client, id) =>
      client.frames.some(({ type, requestId }) => type === "command.result" && requestId === id);

    const first = await connect(t, port, "ws-first");
    await hold(first, "first-history");
    assert.equal(saw(first, "first-history"), false);
    const other = await connect(t, port, "ws-other");
    await hold(other, "other-history");
    assert.equal(saw(other, "first-history"), false);
    assert.equal(saw(other, "other-history"), false);

    const parallelTab = await connect(t, port, "ws-first");
    await parallelTab.command(barrier);
    assert.equal(saw(parallelTab, "first-history"), false);
    first.close();
    other.close();
    await Promise.all([first.closed, other.closed]);
    const firstAgain = await connect(t, port, "ws-first");
    const otherAgain = await connect(t, port, "ws-other");
    await Promise.all([firstAgain.command(barrier), otherAgain.command(barrier)]);
    assert.equal(saw(firstAgain, "first-history"), true);
    assert.equal(saw(firstAgain, "other-history"), false);
    assert.equal(saw(otherAgain, "other-history"), true);
  },
);

test(
  "extension decisions clear completed fixture activity before reconnect",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-extension");
    await createWorkspace(t, port, "ws-first");
    const first = await connect(t, port, "ws-first");
    const snapshotTasks = (client) =>
      client.frames.find(({ type }) => type === "session.snapshot").session.activity.tasks;
    assert.deepEqual(snapshotTasks(first)["36"].state.on, [37, 38]);
    for (const taskId of [37, 38]) {
      const reply = await first.command({ type: "approval.decide", taskId, decision: "deny" });
      assert.equal(reply.ok, true);
    }
    first.close();
    await first.closed;
    assert.deepEqual(snapshotTasks(await connect(t, port, "ws-first")), {});
  },
);

test(
  "fixture bot previews persist with no socket and stay in their workspace",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-many");
    await createWorkspace(t, port, "ws-first");
    await createWorkspace(t, port, "ws-other");
    const say = async (said) => {
      const response = await request(t, port, "/test/said?workspace=ws-first", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 7, said }),
      });
      assert.equal(response.status, 200);
    };
    const preview = (client) =>
      client.frames
        .find(({ type }) => type === "session.snapshot")
        .session.conversations.find(({ id }) => id === 7).said;
    await say("A line before the first connection");
    const first = await connect(t, port, "ws-first");
    const other = await connect(t, port, "ws-other");
    assert.equal(preview(first), "A line before the first connection");
    assert.notEqual(preview(other), preview(first));
    await say("A line with the workspace connected");
    const barrier = {
      type: "conversation.entries",
      conversationId: 1,
      order: "ascending",
      limit: 1,
    };
    await Promise.all([first.command(barrier), other.command(barrier)]);
    const heard = (client) =>
      client.frames.some(
        ({ type, conversation }) =>
          type === "conversation.created" &&
          conversation.id === 7 &&
          conversation.said === "A line with the workspace connected",
      );
    assert.equal(heard(first), true);
    assert.equal(heard(other), false);
  },
);

test("deleted fixture group members stop answering messages", { timeout: 10_000 }, async (t) => {
  const port = await startFixture(t, "s-many");
  await createWorkspace(t, port, "ws-first");
  await createWorkspace(t, port, "ws-other");
  const first = await connect(t, port, "ws-first");
  const other = await connect(t, port, "ws-other");
  const remove = async (conversationId) =>
    assert.equal(
      (
        await first.command({
          type: "conversation.manage",
          conversationId,
          action: { kind: "delete" },
        })
      ).ok,
      true,
    );
  const prompt = { type: "prompt.submit", conversationId: 10, content: "Who can take this?" };
  const replies = (client) =>
    client.frames.flatMap(({ type, conversationId, ops }) =>
      type === "conversation.ops" && conversationId === 10
        ? ops.flatMap(([, , , , entries]) =>
            entries.filter(({ kind }) => kind === "app.bot-post").map(({ data }) => data.from),
          )
        : [],
    );
  await remove(7);
  assert.equal((await first.command(prompt)).ok, true);
  assert.equal((await other.command(prompt)).ok, true);
  assert.deepEqual(replies(first), [11]);
  assert.deepEqual(replies(other), [7]);
  await remove(11);
  assert.equal((await first.command(prompt)).ok, true);
  assert.deepEqual(replies(first), [11]);
});

test(
  "the browser fixture sends the Worker refusal and close for invalid client frames",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-new");
    await createWorkspace(t, port, "ws-frames");
    const cases = [
      {
        raw: new TextEncoder().encode("{"),
        error: "invalid_message",
        code: 1002,
      },
      {
        raw: "x".repeat(MAX_CLIENT_FRAME_CHARACTERS + 1),
        error: "frame_too_large",
        code: 1009,
      },
      {
        raw: "{",
        error: "invalid_command",
        code: 1002,
      },
    ];
    for (const { raw, error, code } of cases) {
      await t.test(error, async (t) => {
        const client = await connect(t, port, "ws-frames");
        client.sendRaw(raw);
        const closed = await client.closed;
        const frameError = client.frames.find((frame) => frame.type === "error");
        const decoded = parseServerEventEnvelope(JSON.stringify(frameError));
        assert.equal(decoded.type, "error");
        assert.equal(decoded.error.code, error);
        assert.equal(closed.code, code);
      });
    }
  },
);

test(
  "fixture scoped clears preserve a draft in another chat and keep a cleared seed cleared",
  { timeout: 10_000 },
  async (t) => {
    const port = await startFixture(t, "s-draft");
    await createWorkspace(t, port, "ws-draft");
    const snapshot = (client) =>
      client.frames.find(({ type }) => type === "session.snapshot").session;

    const first = await connect(t, port, "ws-draft");
    assert.equal(snapshot(first).draft.conversationId, 1);
    const draft = {
      text: "Keep this draft",
      quoteAuthor: "",
      quoteText: "",
      conversationId: 7,
      images: [],
    };
    assert.equal((await first.command({ type: "draft.save", draft })).ok, true);
    assert.equal((await first.command({ type: "draft.clear", conversationId: 8 })).ok, true);
    assert.deepEqual(snapshot(await connect(t, port, "ws-draft")).draft, draft);
    assert.equal((await first.command({ type: "draft.clear", conversationId: 7 })).ok, true);
    assert.equal(snapshot(await connect(t, port, "ws-draft")).draft, undefined);
  },
);
