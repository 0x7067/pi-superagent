// The transcript is read from the protocol's views directly (parseServerEventEnvelope, view operations), not through
// ../src/client/session-state.ts: Exact refuses that module's dependency chain (pi-durable -> chord, pi-ai), whose
// guarded `Buffer` and `process` uses its portability check cannot see. See the gate report; this file swaps to the
// shared reducer once that import builds.
import { applyImmutable } from "@earendil-works/chord/delta";
import { parseServerEventEnvelope } from "./shared/protocol.ts";
import type { Answer, Result, Sources } from "./app.contract.d.ts";

// The agent Worker's origin is a build-time setting (app.json "env"); the local fixture server is the default.
const AGENT: string = import.meta.env.AGENT_URL ?? "http://127.0.0.1:4801";
// The grants hold the build's origin for fetch. A WebSocket origin cannot be derived from it in a grant, which the
// build reads without running, so sockets are granted by scheme; the URL below is still built from AGENT alone.
export const grants = `net.fetch ${AGENT}\nnet.websocket wss:\nnet.websocket ws:`;

type Entry = { id: number; role: string; text: string };
type Runtime = { view: unknown; entries: Entry[]; error: string; status: string };
const runtimes = new Map<string, Runtime>();

const authorized = (token: string): Record<string, string> =>
  token === "" ? {} : { authorization: `Bearer ${token}` };

const titleOf = (session: { id: string; title?: unknown }): string =>
  typeof session.title === "string" && session.title !== ""
    ? session.title
    : `Session ${session.id.slice(0, 8)}`;

const listSessions = async (token: string): Promise<Result<"listSessions">> => {
  const response = await fetch(`${AGENT}/api/sessions`, {
    headers: authorized(token),
    redirect: "error",
  });
  if (response.status === 401) return { unauthorized: true, error: "", sessions: [] };
  if (!response.ok)
    return {
      unauthorized: false,
      error: `The session list failed (${response.status}).`,
      sessions: [],
    };
  const body: unknown = await response.json();
  const listed =
    typeof body === "object" && body !== null && "sessions" in body && Array.isArray(body.sessions)
      ? body.sessions
      : [];
  const sessions = listed.flatMap((value: unknown) =>
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
      ? [
          {
            id: value.id,
            title: titleOf({ id: value.id, title: "title" in value ? value.title : undefined }),
          },
        ]
      : [],
  );
  return { unauthorized: false, error: "", sessions };
};

const createSession = async (token: string): Promise<Result<"createSession">> => {
  const response = await fetch(`${AGENT}/api/sessions`, {
    method: "POST",
    headers: authorized(token),
    redirect: "error",
  });
  if (response.status === 401) return { ok: false, id: "", error: "The token was refused." };
  if (!response.ok)
    return { ok: false, id: "", error: `Creating a session failed (${response.status}).` };
  const body: unknown = await response.json();
  const id =
    typeof body === "object" &&
    body !== null &&
    "sessionId" in body &&
    typeof body.sessionId === "string"
      ? body.sessionId
      : "";
  return id === ""
    ? { ok: false, id: "", error: "The server returned no session." }
    : { ok: true, id, error: "" };
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) =>
            typeof part === "object" &&
            part !== null &&
            "text" in part &&
            typeof part.text === "string"
              ? part.text
              : "",
          )
          .filter(Boolean)
          .join("\n")
      : "";

const entriesOf = (view: { entries: unknown[] }): Entry[] =>
  view.entries.flatMap((entry: any) => {
    const message = entry?.model?.[0];
    return message &&
      (message.role === "user" || message.role === "assistant") &&
      typeof entry.id === "number"
      ? [{ id: entry.id, role: message.role as string, text: textOf(message.content) }]
      : [];
  });

const live = (runtime: Runtime | undefined, status: string): Result<"follow"> => ({
  status,
  error: runtime?.error ?? "",
  entries: runtime?.entries ?? [],
});

const apply = (runtime: Runtime, data: string): void => {
  const event = parseServerEventEnvelope(data);
  if (event.type === "conversation.view" && event.conversationId === 1) {
    runtime.view = event.view;
  } else if (
    event.type === "conversation.ops" &&
    event.conversationId === 1 &&
    runtime.view !== undefined
  ) {
    runtime.view = applyImmutable(runtime.view as never, event.ops);
  } else return;
  runtime.entries = entriesOf(runtime.view as { entries: unknown[] });
};

const sources: Sources = {
  listSessions: ([token]) => listSessions(token),
  createSession: ([token]) => createSession(token),
  // A WebSocket is a fetch of a ws: URL with exactStream, opened synchronously. The browser's socket cannot set
  // headers, so the device token rides in the query.
  follow: ([id, token, attempt]) =>
    fetch(
      `${AGENT.replace(/^http/, "ws")}/api/sessions/${encodeURIComponent(id)}${token === "" ? "" : `?token=${encodeURIComponent(token)}`}`,
      {
        exactStream(event) {
          if (event.type === "open") {
            const runtime: Runtime = { view: undefined, entries: [], error: "", status: "live" };
            runtimes.set(`${id}:${attempt}`, runtime);
            return live(runtime, "live");
          }
          const runtime = runtimes.get(`${id}:${attempt}`);
          if (event.type === "message" && typeof event.data === "string" && runtime !== undefined) {
            try {
              apply(runtime, event.data);
            } catch {
              runtime.error = "The server sent a frame this client cannot read.";
            }
            return live(runtime, "live");
          }
          if (event.type === "close" || event.type === "error") {
            if (runtime !== undefined) runtime.status = "offline";
            return live(runtime, "offline");
          }
          return live(runtime, runtime?.status ?? "connecting");
        },
      },
    ),
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
