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
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
// `sh -c` rather than `shell: true`: Nimbus's Node runs a command line through its shell only that way (its own `exec`
// does the same), and a command started as `shell: true` ends at once with 127.
const server = spawn("sh", ["-c", config.command], { stdio: ["pipe", "pipe", "pipe"] });
const waiting = new Map();
let next = 1;

// What the server last wrote to its error stream, for the client to read when it ends.
let said = "";
server.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
  said = (said + chunk).slice(-2000);
});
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
server.on("exit", (code, signal) =>
  end(`The server's command ended (${signal ?? `exit ${code}`})`, code ?? 1),
);
server.on("error", (error) => end(`The server's command did not start (${error.message})`, 1));

const send = (message) => {
  if (gone === undefined) server.stdin.write(`${JSON.stringify(message)}\n`);
};

createInterface({ input: server.stdout }).on("line", (line) => {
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
