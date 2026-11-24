// The session's config override and the workspace's weekly pool of model spend.
//   GET | PUT | DELETE /api/config  the session's config override: the file's keys and the override in force ("s-config"
//                                    opens with one), written by PUT {"text": "record: false"} and cleared by DELETE. A text
//                                    the Worker would refuse answers 400 with its message.
//   GET | PUT | DELETE /api/spend   the workspace's weekly pool of model spend ("s-config" opens with $50 of it and $12.40
//                                    used), set by PUT {"usd": 80} and cleared by DELETE as the Worker does: each write
//                                    sends every socket session.spend, and a pool out of range answers 400 with its message.
import { json, mode, send, sockets, type Feature } from "../core.ts";
import { conversationsOf } from "./conversations.ts";

/** The session's config override, as the Worker keeps it; `s-config` starts with one in force. */
type FixtureOverride = { readonly text: string; readonly by: string; readonly at: number };
const configFile = { keys: ["maxDailySpend", "record"] as string[], problem: "" };
let configOverride: FixtureOverride | null = null;
/** The workspace's weekly pool of model spend in US dollars, or null while it has none. */
let spendPool: number | null = null;
/** The week's spend against it, and its reset: next Monday 2023-11-20 at 00:00 UTC. */
const spendUsage = () => ({
  usedUsd: 12.4,
  ...(spendPool === null ? {} : { poolUsd: spendPool }),
  resetAt: 1_700_438_400_000,
});

/** The keys a document names, as the Worker's own parse reads them: one per line, before its colon. */
const overrideKeys = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => /^([\w]+)\s*:/.exec(line)?.[1] ?? "")
    .filter((key) => key !== "");

export const config: Feature = {
  select() {
    // s-config's snapshot also carries the week's model spend against a $50 pool, as the Worker sends it while the
    // workspace has one.
    spendPool = mode.scenario === "s-config" ? 50 : null;
    // s-config opens with a repair in force, as a person leaves one while the file is fixed: the line says so.
    configOverride =
      mode.scenario === "s-config"
        ? { text: "record: true", by: "kim", at: 1_700_000_000_000 }
        : null;
  },
  snapshot: () => ({
    // The repair in force, as the Worker's snapshot carries it: one line wherever a person looks.
    ...(configOverride === null
      ? {}
      : {
          config: {
            keys: overrideKeys(configOverride.text),
            by: configOverride.by,
            at: configOverride.at,
          },
        }),
    // The week's model spend against the workspace's pool, while it has one.
    ...(spendPool === null ? {} : { spend: spendUsage() }),
  }),
  api: [
    (request, { path: apiPath }) => {
      if (apiPath === "/api/config") {
        // The Worker's own answers: the settings a workspace may hold, and the ones a person set, refused when they cannot
        // be read.
        if (request.method === "GET") {
          return json({
            file:
              configFile.problem === ""
                ? { keys: configFile.keys }
                : { keys: [], problem: configFile.problem },
            ...(configOverride === null
              ? {}
              : {
                  override: {
                    text: configOverride.text,
                    by: configOverride.by,
                    at: configOverride.at,
                    keys: overrideKeys(configOverride.text),
                  },
                }),
          });
        }
        if (request.method === "DELETE") {
          configOverride = null;
          for (const socket of sockets)
            send(socket, {
              type: "session.snapshot",
              session: { conversations: conversationsOf(socket.data.id) },
            });
          return json({ ok: true });
        }
        if (request.method === "PUT") {
          return request.json().then((body: { text?: string }) => {
            const text = typeof body.text === "string" ? body.text : "";
            if (text.includes("record: [")) {
              return json(
                {
                  ok: false,
                  error: "settings: Flow sequence in block collection must be inside brackets",
                },
                400,
              );
            }
            if (text.includes("merge:")) {
              return json(
                {
                  ok: false,
                  error:
                    "settings: \`merge\` is not a setting; the settings are maxDailySpend, record",
                },
                400,
              );
            }
            configOverride = { text, by: "kim", at: 1_700_000_100_000 };
            for (const socket of sockets)
              send(socket, {
                type: "session.snapshot",
                session: {
                  conversations: conversationsOf(socket.data.id),
                  config: {
                    keys: overrideKeys(text),
                    by: configOverride.by,
                    at: configOverride.at,
                  },
                },
              });
            return json({ ok: true, keys: overrideKeys(text) });
          });
        }
        return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
      }
      return undefined;
    },
    (request, { path: apiPath }) => {
      if (apiPath === "/api/spend") {
        // The Worker's own answers: the week's use against the pool, and a write that every socket hears of.
        const written = () => {
          for (const socket of sockets)
            send(socket, { type: "session.spend", spend: spendUsage() });
          return json({ ok: true, spend: spendUsage() });
        };
        if (request.method === "GET") return json(spendUsage());
        if (request.method === "DELETE") {
          spendPool = null;
          return written();
        }
        if (request.method === "PUT") {
          return request.json().then((body: { usd?: unknown }) => {
            if (typeof body.usd !== "number") {
              return json({ error: "the weekly pool needs `usd`, a number of US dollars" }, 400);
            }
            if (!Number.isFinite(body.usd) || body.usd < 0 || body.usd > 100_000) {
              return json(
                {
                  ok: false,
                  error: "the weekly pool must be a number of US dollars from 0 to 100000",
                },
                400,
              );
            }
            spendPool = body.usd;
            return written();
          });
        }
        return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
      }
      return undefined;
    },
  ],
};
