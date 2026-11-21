// The bridge a command (stdio) MCP server runs behind on the workspace's computer (src/mcp.ts): it starts the server's
// command, speaks MCP's stdio transport to it (one JSON-RPC message per line), and serves Streamable HTTP on a port of
// the computer, which only the workspace's Session reaches. It needs nothing but Node's own modules.
//
//   node mcp-bridge.mjs <config.json>     the config: {"port": 8700, "command": "npx -y @modelcontextprotocol/server-everything"}
//
// The Session connects for each use (initialize, then its requests), while the server keeps one stdio session for its
// life. So the server is initialized once, by the first client, and every later client's `initialize` gets that answer
// under its own id. Each request is sent under an id of the bridge's own, so two clients' ids never meet. Answers go back
// as JSON (the transport's single-response form); the server's notifications are dropped, and a request of its own
// (sampling, roots) is answered as not supported, since no client here offers one.
import { exec, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const waiting = new Map();
let next = 1;
// What the server last wrote to its error stream, for the client to read when it ends.
let said = "";
// Why the server is gone, once it is: every request from then on gets it as its error.
let gone;
const end = (why, code) => {
  if (gone !== undefined) return;
  gone = { code: -32000, message: `${why}: ${said.trim() || "it wrote nothing"}` };
  for (const answer of waiting.values()) answer({ jsonrpc: "2.0", error: gone });
  waiting.clear();
  // The bridge dies with its server, and the computer starts both again; first, a client has a while to read why.
  setTimeout(() => process.exit(code), 10_000).unref();
};

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const run = (command) =>
  new Promise((resolve, reject) =>
    exec(command, { maxBuffer: 1 << 22 }, (error, stdout, stderr) =>
      error
        ? reject(new Error(`${command}: ${String(stderr).trim() || error.message}`))
        : resolve(stdout),
    ),
  );

/** Where `npx` packages are installed for the bridge, kept across restarts. */
const PACKAGES = `${process.env.HOME || "/home/user"}/.pi/mcp/packages`;
const NPX = /^npx\s+(?:(?:-y|--yes)\s+)?((?:@[^/\s]+\/)?[^@\s]+)(@\S+)?(.*)$/u;

/**
 * The command line the server runs as. WORKAROUND for Nimbus 0.26's process model, not a design: Nimbus starts a Node
 * program it judges a server, one whose code can reach `createServer` or `listen` (every official MCP server's can,
 * through its HTTP mode), as a detached resident without the pipe to its standard input, so `npx <server>` or
 * `node <its entry>` started here ends at once with nothing said. Imported from `node -e`, whose own code starts no
 * server, the same program stays this bridge's child, with its pipes. So an `npx` package is installed here and its bin
 * imported that way; any other command runs as given. Upstream: Nimbus keeping a piped stdin for a resident it starts
 * from a process's child_process.
 */
async function commandLine(command) {
  const npx = NPX.exec(command.trim());
  if (npx === null) return command;
  const [, name, version = "", args] = npx;
  await run(
    `mkdir -p ${quote(PACKAGES)} && cd ${quote(PACKAGES)} && { test -f package.json || echo '{"private":true}' > package.json; } && npm install --no-audit --no-fund ${quote(name + version)}`,
  );
  const root = `${PACKAGES}/node_modules/${name}`;
  const manifest = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  const bin =
    typeof manifest.bin === "string"
      ? manifest.bin
      : (manifest.bin?.[name.split("/").pop()] ?? Object.values(manifest.bin ?? {})[0]);
  if (typeof bin !== "string")
    throw new Error(`${name} has no program to run (no "bin" in its package.json)`);
  const entry = `${root}/${bin.replace(/^\.\//u, "")}`;
  const code = `process.argv.splice(1, 0, ${JSON.stringify(entry)}); await import(${JSON.stringify(entry)});`;
  return `node --input-type=module -e ${quote(code)}${args}`;
}

// `sh -c` rather than `shell: true`: Nimbus's Node runs a command line through its shell only that way (its own `exec`
// does the same), and a command started as `shell: true` ends at once with 127.
const started = commandLine(config.command).then(
  (line) => {
    const child = spawn("sh", ["-c", line], { stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      said = (said + chunk).slice(-2000);
    });
    child.on("exit", (code, signal) =>
      end(`The server's command ended (${signal ?? `exit ${code}`})`, code ?? 1),
    );
    child.on("error", (error) => end(`The server's command did not start (${error.message})`, 1));
    listen(child.stdout);
    return child;
  },
  (error) => {
    said = error.message;
    end("The server could not be installed", 1);
    return undefined;
  },
);

const send = async (message) => {
  const server = await started;
  if (gone === undefined) server?.stdin.write(`${JSON.stringify(message)}\n`);
};

function listen(output) {
  createInterface({ input: output }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // A line that is not a message (a server's stray log) is not one.
    }
    if (message.method === undefined) {
      const answer = waiting.get(message.id);
      if (answer === undefined) return;
      waiting.delete(message.id);
      answer(message);
    } else if (message.id !== undefined) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not offered" } });
    }
  });
}

/** One request to the server, under an id of the bridge's own: the server's answer, under the client's id. */
const ask = (request) =>
  new Promise((resolve) => {
    if (gone !== undefined) return resolve({ jsonrpc: "2.0", id: request.id, error: gone });
    const id = next++;
    waiting.set(id, (answer) => resolve({ ...answer, id: request.id }));
    send({ ...request, id });
  });

let initialized;
/** What one message of a client gets back: an answer for a request, nothing for anything else. */
async function handle(message) {
  if (message.method === "initialize") {
    initialized ??= ask(message).then((answer) => {
      if (answer.error === undefined) send({ jsonrpc: "2.0", method: "notifications/initialized" });
      else initialized = undefined;
      return answer;
    });
    return { ...(await initialized), id: message.id };
  }
  // The bridge told the server once; a client's own notice would be a second.
  if (message.method === "notifications/initialized") return undefined;
  if (message.method === undefined) return undefined; // An answer to a request of the server's: none was asked.
  if (message.id === undefined) {
    send(message);
    return undefined;
  }
  return ask(message);
}

createServer(async (request, response) => {
  // No stream of the server's own messages (GET), and no session to end (DELETE): the bridge holds the one session.
  if (request.method === "GET") return response.writeHead(405, { Allow: "POST" }).end();
  if (request.method === "DELETE") return response.writeHead(200).end();
  if (request.method !== "POST") return response.writeHead(405, { Allow: "POST" }).end();
  let body = "";
  for await (const chunk of request) body += chunk;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const error = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
    return response
      .writeHead(400, { "Content-Type": "application/json" })
      .end(JSON.stringify(error));
  }
  const batch = Array.isArray(parsed);
  const answers = (await Promise.all((batch ? parsed : [parsed]).map(handle))).filter(Boolean);
  if (answers.length === 0) return response.writeHead(202).end();
  response
    .writeHead(200, { "Content-Type": "application/json" })
    .end(JSON.stringify(batch ? answers : answers[0]));
}).listen(config.port);
