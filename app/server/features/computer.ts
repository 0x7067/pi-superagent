// The workspace's browser: a bot's still, the live screen, and Teach a task.
//   GET  /api/computer/still?chat=<n>     a still of that bot's screen; 204 while POST /test/mode {"computer":
//                                         "asleep"} says the browser is not running.
//   GET  /api/computer/screen/            the live screen's page; POST show, record, record/stop, record/cancel and
//                                         GET status as src/browser.ts answers them.
//   GET  /test/computer/<call>            200 only when the last browser call was that one, such as `show-40` or
//                                         `record-stop-40` (with ?description=<words>, only when it carried them).
import { cors, json, mode, type Feature } from "../core.ts";
import { CHART } from "../entries.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

const computerStillReply = workspaceReplyFor("computer-still");
const computerStatusReply = workspaceReplyFor("computer-status");

/** The last call the app made to the browser, as /test/computer reads it. */
let lastComputer = "";
let lastTaught = "";
const recordings = new Map<string, { startedAt: number; bot?: number; ended?: true }>();

/** A still of a bot's screen: the chart s-images attaches, as a page the bot has open. */
const STILL = Uint8Array.from(atob(CHART), (character) => character.charCodeAt(0));

/** The workspace's browser as src/browser.ts answers it: a bot's still, the live screen and Teach a task. */
async function computerAnswer(
  request: Request,
  path: string,
  workspace: string,
): Promise<Response> {
  const rest = path.slice("/api/computer/".length);
  const body = async (): Promise<Record<string, unknown>> =>
    ((await request.json().catch(() => ({}))) as Record<string, unknown>) ?? {};
  if (rest === "still" && request.method === "GET") {
    const answer =
      mode.computer === "asleep"
        ? new Response(null, { status: 204, headers: cors })
        : new Response(STILL, { headers: { ...cors, "Content-Type": "image/png" } });
    return computerStillReply(workspace, "GET", answer);
  }
  if (rest.startsWith("screen/"))
    return new Response("<!doctype html><title>Screen</title><p>The bot's screen</p>", {
      headers: { ...cors, "Content-Type": "text/html; charset=utf-8" },
    });
  if (rest === "status" && request.method === "GET") {
    const recording = recordings.get(workspace);
    return computerStatusReply(
      workspace,
      "GET",
      json({
        running: mode.computer !== "asleep",
        ...(recording === undefined
          ? {}
          : { elapsedMs: Math.max(0, Date.now() - recording.startedAt) }),
        ...(recording === undefined
          ? {}
          : {
              [recording.ended ? "unsaved" : "recording"]: {
                startedAt: recording.startedAt,
                ...(recording.bot === undefined ? {} : { bot: recording.bot }),
                steps: 0,
              },
            }),
      }),
    );
  }
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const sent = await body();
  const chat = typeof sent.chat === "number" ? sent.chat : 1;
  if (rest === "show") {
    lastComputer = `show-${chat}`;
    return json({ ok: true });
  }
  if (rest === "record") {
    lastComputer = `record-${chat}`;
    const startedAt = Date.now();
    recordings.set(workspace, { startedAt, bot: chat });
    return json({ startedAt, elapsedMs: 0 });
  }
  const recording = recordings.get(workspace);
  if (rest === "record/stop") {
    if (recording === undefined || sent.startedAt !== recording.startedAt)
      return json({ ok: false, error: "That recording is no longer there to save" }, 404);
    lastComputer = `record-stop-${chat}`;
    lastTaught = typeof sent.description === "string" ? sent.description : "";
    recordings.delete(workspace);
    return json({ ok: true, conversationId: chat, steps: 4 });
  }
  if (rest === "record/cancel") {
    if (recording === undefined || sent.startedAt !== recording.startedAt)
      return json({ ok: true });
    lastComputer = `record-cancel-${chat}`;
    recordings.delete(workspace);
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

export const computer: Feature = {
  select() {
    lastComputer = "";
    lastTaught = "";
    recordings.clear();
    mode.computer = "ok";
  },
  workspaceDeleted(workspace) {
    recordings.delete(workspace);
  },
  open: [
    (request, { url }) => {
      const finishing = /^\/test\/computer\/finish\/([^/]+)$/u.exec(url.pathname);
      if (request.method === "POST" && finishing !== null) {
        const current = recordings.get(finishing[1]);
        if (current === undefined) return json({ ok: false }, 404);
        recordings.set(
          finishing[1],
          url.searchParams.has("legacy")
            ? {
                startedAt: current.startedAt,
                ...(url.searchParams.has("active") ? {} : { ended: true }),
              }
            : { ...current, ended: true },
        );
        return json({ ok: true });
      }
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
    (request, { path: apiPath, workspace = "" }) => {
      if (apiPath.startsWith("/api/computer/")) return computerAnswer(request, apiPath, workspace);
      return undefined;
    },
  ],
};
