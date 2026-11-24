// The workspace's browser: a bot's still, the live screen, and Teach a task.
//   GET  /api/computer/still?chat=<n>     a still of that bot's screen; 204 while POST /test/mode {"computer":
//                                         "asleep"} says the browser is not running.
//   GET  /api/computer/screen/            the live screen's page; POST show, record, record/stop, record/cancel and
//                                         GET status as src/browser.ts answers them.
//   GET  /test/computer/<call>            200 only when the last browser call was that one, such as `show-40` or
//                                         `record-stop-40` (with ?description=<words>, only when it carried them).
import { cors, json, mode, type Feature } from "../core.ts";
import { CHART } from "../entries.ts";

/** The last call the app made to the browser, and the recording under way. */
let lastComputer = "";
let lastTaught = "";
let recordingAt = 0;
let recordingBot = 0;

/** A still of a bot's screen: the chart s-images attaches, as a page the bot has open. */
const STILL = Uint8Array.from(atob(CHART), (character) => character.charCodeAt(0));

/** The workspace's browser as src/browser.ts answers it: a bot's still, the live screen and Teach a task. */
async function computerAnswer(request: Request, path: string): Promise<Response> {
  const rest = path.slice("/api/computer/".length);
  const body = async (): Promise<Record<string, unknown>> =>
    ((await request.json().catch(() => ({}))) as Record<string, unknown>) ?? {};
  if (rest === "still" && request.method === "GET")
    return mode.computer === "asleep"
      ? new Response(null, { status: 204, headers: cors })
      : new Response(STILL, { headers: { ...cors, "Content-Type": "image/png" } });
  if (rest.startsWith("screen/"))
    return new Response("<!doctype html><title>Screen</title><p>The bot's screen</p>", {
      headers: { ...cors, "Content-Type": "text/html; charset=utf-8" },
    });
  if (rest === "status" && request.method === "GET")
    return json({
      running: mode.computer !== "asleep",
      ...(recordingAt === 0
        ? {}
        : { recording: { startedAt: recordingAt, steps: 0, bot: recordingBot } }),
    });
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const sent = await body();
  const chat = typeof sent.chat === "number" ? sent.chat : 1;
  if (rest === "show") {
    lastComputer = `show-${chat}`;
    return json({ ok: true });
  }
  if (rest === "record") {
    lastComputer = `record-${chat}`;
    recordingAt = Date.now();
    recordingBot = chat;
    return json({ startedAt: recordingAt });
  }
  if (rest === "record/stop") {
    if (recordingAt === 0 || sent.startedAt !== recordingAt)
      return json({ ok: false, error: "That recording is no longer there to save" }, 404);
    lastComputer = `record-stop-${chat}`;
    lastTaught = typeof sent.description === "string" ? sent.description : "";
    recordingAt = 0;
    return json({ ok: true, conversationId: chat, steps: 4 });
  }
  if (rest === "record/cancel") {
    if (sent.startedAt !== recordingAt) return json({ ok: true });
    lastComputer = `record-cancel-${chat}`;
    recordingAt = 0;
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

export const computer: Feature = {
  select() {
    lastComputer = "";
    lastTaught = "";
    recordingAt = 0;
    mode.computer = "ok";
  },
  open: [
    (request, { url }) => {
      const computerCall = /^\/test\/computer\/(.+)$/u.exec(url.pathname);
      if (computerCall !== null) {
        const description = url.searchParams.get("description");
        return computerCall[1] === lastComputer &&
          (description === null || description === lastTaught)
          ? json({ ok: true })
          : json({ last: lastComputer, description: lastTaught }, 409);
      }
      return undefined;
    },
  ],
  api: [
    (request, { path: apiPath }) => {
      if (apiPath.startsWith("/api/computer/")) return computerAnswer(request, apiPath);
      return undefined;
    },
  ],
};
