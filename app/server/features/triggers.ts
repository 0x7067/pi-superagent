// The workspace's webhook routines.
//   GET  /api/triggers, DELETE /api/triggers/<id>   the workspace's webhook routines (src/trigger-routes.ts).
import { json, type Feature } from "../core.ts";

/** The webhook routines of s-details, as the Worker lists them; a DELETE takes one away for the rest of the test. */
const hooksDetails = () => [
  {
    id: "40-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
    conversationId: 40,
    instruction: "Triage the new Sentry issue",
    createdAt: 1_700_000_000_000,
    by: "kim",
    url: "https://agent.example/api/hooks/40-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  },
];
let hooks: ReturnType<typeof hooksDetails> = [];

export const triggers: Feature = {
  select(scenario) {
    hooks = scenario === "s-details" ? hooksDetails() : [];
  },
  api: [
    (request, { path: apiPath }) => {
      // The workspace's webhook routines, as src/trigger-routes.ts lists and deletes them.
      if (apiPath === "/api/triggers" && request.method === "GET") return json({ triggers: hooks });
      const hookPath = /^\/api\/triggers\/([^/]+)$/u.exec(apiPath);
      if (hookPath !== null && request.method === "DELETE") {
        const before = hooks.length;
        hooks = hooks.filter((each) => each.id !== decodeURIComponent(hookPath[1]!));
        return hooks.length < before
          ? json({ deleted: true })
          : json({ error: "No such trigger" }, 404);
      }
      return undefined;
    },
  ],
};
