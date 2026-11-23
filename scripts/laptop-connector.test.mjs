// The laptop connector (src/laptop/connector.mjs) as a machine runs it, under Node: what it says as it connects, what it
// runs and with which environment, and when it stops dialing. Its workspace here is a WebSocket server on this machine.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  commandEnvironment,
  connect,
  createHandler,
  insecure,
  machineName,
  PROTOCOL,
  socketUrl,
} from "../src/laptop/connector.mjs";

const cloudflareRequire = createRequire(import.meta.resolve("@cloudflare/vite-plugin"));
const { WebSocketServer } = createRequire(cloudflareRequire.resolve("miniflare"))("ws");

test("a machine's name is one a bot can write", () => {
  assert.equal(machineName("Ada's MacBook Pro.local"), "Ada-s-MacBook-Pro");
  assert.equal(machineName("--studio"), "studio");
  assert.equal(machineName("..."), "laptop");
});

test("the socket is the workspace's, or the repository's without one", () => {
  assert.equal(
    socketUrl("https://agent.example/x?y=1"),
    "wss://agent.example/api/sessions/repo/laptop",
  );
  assert.equal(
    socketUrl("http://localhost:8798", "w1"),
    "ws://localhost:8798/api/workspaces/w1/sessions/repo/laptop",
  );
});

test("a command runs in the login shell with the machine's environment, without the connector's settings", async () => {
  const env = commandEnvironment({
    ...process.env,
    SHELL: "/bin/sh",
    PI_SUPERAGENT_TOKEN: "pst_secret",
    PI_SUPERAGENT_URL: "https://agent.example",
    MY_LOGIN: "kept",
  });
  assert.equal(env.PI_SUPERAGENT_TOKEN, undefined);
  assert.equal(env.PI_SUPERAGENT_URL, undefined);
  const handle = createHandler({ env });
  const dir = await mkdtemp(join(tmpdir(), "laptop-cwd-"));
  try {
    const result = await handle({ op: "exec", command: 'echo "$MY_LOGIN"; pwd -P', cwd: dir });
    assert.equal(result.exitCode, 0);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.at(-2), "kept");
    assert.equal(lines.at(-1), await realpath(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A grandchild left holding the pipes would keep the call open for its 30 seconds, past the test's own limit.
test(
  "a command past its deadline ends, all of it, with exit code 124",
  { timeout: 10_000 },
  async () => {
    const handle = createHandler({ env: { ...process.env, SHELL: "/bin/sh" } });
    const result = await handle({
      op: "exec",
      command: "sleep 30 & sleep 30",
      cwd: tmpdir(),
      timeoutMs: 300,
    });
    assert.equal(result.exitCode, 124);
  },
);

test("a keyed command runs once, and its result can be asked for again", async () => {
  const handle = createHandler({ env: { ...process.env, SHELL: "/bin/sh" } });
  const call = { op: "start", key: "c1", command: "echo once", cwd: tmpdir() };
  assert.deepEqual(await handle(call), { started: true });
  assert.deepEqual(await handle(call), { started: false });
  let state;
  // A real process ends on its own time: the test looks again after another command has run to its end.
  for (let tries = 0; tries < 100; tries++) {
    state = await handle({ op: "result", key: "c1" });
    if (state.status === "done") break;
    await handle({ op: "exec", command: "true", cwd: tmpdir() });
  }
  assert.deepEqual(state, {
    status: "done",
    result: { exitCode: 0, stdout: "once\n", stderr: "" },
  });
  assert.deepEqual(await handle({ op: "result", key: "other" }), { status: "unknown" });
});

test("files are read, written, listed and looked at as the workspace's file tools expect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laptop-"));
  try {
    const handle = createHandler();
    const path = join(dir, "a", "b.txt");
    assert.equal(await handle({ op: "read", path }), null);
    assert.equal(await handle({ op: "stat", path }), null);
    await handle({ op: "write", path, base64: Buffer.from("hello").toString("base64") });
    assert.equal(await readFile(path, "utf8"), "hello");
    assert.deepEqual(await handle({ op: "read", path }), {
      base64: Buffer.from("hello").toString("base64"),
    });
    assert.equal((await handle({ op: "stat", path })).kind, "file");
    assert.deepEqual(
      (await handle({ op: "list", path: join(dir, "a") })).map(({ name, kind, size }) => ({
        name,
        kind,
        size,
      })),
      [{ name: "b.txt", kind: "file", size: 5 }],
    );
    await assert.rejects(handle({ op: "read", path: dir }), /is a directory/u);
    await assert.rejects(handle({ op: "teleport" }), /no operation teleport/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the connector says hello with its token, answers calls, and stops when the workspace refuses it", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const { port } = server.address();
  const seen = { authorization: undefined, path: undefined, hello: undefined, result: undefined };
  server.on("connection", (socket, request) => {
    seen.authorization = request.headers.authorization;
    seen.path = request.url;
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === "hello") {
        seen.hello = frame;
        socket.send(JSON.stringify({ type: "welcome", name: frame.name }));
        socket.send(
          JSON.stringify({ type: "call", id: "1", op: "exec", command: "echo hi", cwd: tmpdir() }),
        );
      }
      if (frame.type === "result") {
        seen.result = frame;
        socket.close(1008, "This device was signed out");
      }
    });
  });
  const lines = [];
  const reason = await connect({
    url: `http://127.0.0.1:${port}`,
    token: "pst_device",
    workspace: "w1",
    name: "ada-mbp",
    log: (line) => lines.push(line),
  });
  server.close();
  assert.equal(reason, "This device was signed out");
  assert.equal(seen.authorization, "Bearer pst_device");
  assert.equal(seen.path, "/api/workspaces/w1/sessions/repo/laptop");
  assert.equal(seen.hello.version, PROTOCOL);
  assert.equal(seen.hello.name, "ada-mbp");
  assert.ok(seen.hello.home.startsWith("/"));
  assert.ok(seen.hello.shell.length > 0);
  assert.ok(seen.hello.os.length > 0);
  assert.equal(seen.result.id, "1");
  assert.equal(seen.result.ok, true);
  assert.equal(seen.result.value.exitCode, 0);
  // The person's login shell runs it, whose profile may print first.
  assert.ok(seen.result.value.stdout.endsWith("hi\n"));
  assert.ok(lines.some((line) => line.includes("Connected") && line.includes("ada-mbp")));
  assert.ok(lines.some((line) => line.includes("ran: echo hi")));
});

test("a character a command writes across two chunks comes back whole", async () => {
  const handle = createHandler({ env: { ...process.env, SHELL: "/bin/sh" } });
  const result = await handle({
    op: "exec",
    command: "printf '\\303'; sleep 0.2; printf '\\251\\n'",
    cwd: tmpdir(),
  });
  assert.equal(result.stdout.split("\n").at(-2), "é");
});

test("the device token goes over https, or plain http only to this machine", async () => {
  assert.equal(insecure("https://agent.example"), undefined);
  assert.equal(insecure("http://localhost:8798"), undefined);
  assert.equal(insecure("http://127.0.0.1:8798"), undefined);
  assert.equal(insecure("http://pi-superagent.localhost:1355"), undefined);
  assert.match(insecure("http://agent.example"), /https/u);
  assert.match(insecure("http://127.0.0.1.example"), /https/u);
  const lines = [];
  const reason = await connect({
    url: "http://agent.example",
    token: "pst_device",
    log: (line) => lines.push(line),
  });
  assert.match(reason, /https/u);
});

test(
  "a token the workspace refuses at the handshake stops the connector",
  { timeout: 10_000 },
  async () => {
    const server = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"This device was signed out"}');
    });
    server.on("upgrade", (_request, socket) => {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    });
    server.listen(0);
    await once(server, "listening");
    const lines = [];
    const reason = await connect({
      url: `http://127.0.0.1:${server.address().port}`,
      token: "pst_revoked",
      log: (line) => lines.push(line),
    });
    server.close();
    assert.match(reason, /401/u);
    assert.ok(!lines.some((line) => line.startsWith("Disconnected")));
  },
);

test("a workspace that stops answering pings is dialed again", { timeout: 10_000 }, async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  let dials = 0;
  server.on("connection", (socket) => {
    dials += 1;
    // The first socket hears the hello and then nothing, as one a sleep left behind; the second is refused to end.
    if (dials === 2) socket.close(1008, "enough");
  });
  const lines = [];
  const reason = await connect({
    url: `http://127.0.0.1:${server.address().port}`,
    token: "pst_device",
    log: (line) => lines.push(line),
    pingEveryMs: 50,
    quietAfterMs: 200,
  });
  server.close();
  assert.equal(reason, "enough");
  assert.equal(dials, 2);
  assert.ok(lines.some((line) => line.includes("stopped answering")));
});
