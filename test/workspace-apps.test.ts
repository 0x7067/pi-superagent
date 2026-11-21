import { describe, expect, it } from "vitest";
import {
  type AppsAnswer,
  appsApi,
  type AppsRequest,
  appsRoute,
  type AppsView,
} from "../src/workspace-apps.ts";

const VIEW: AppsView = {
  ready: true,
  connectors: [],
  mcp: [],
  logins: [],
  forms: [],
  slack: {
    url: "https://agent.example/api/hooks/slack",
    configured: false,
    replies: false,
    bot: 1,
    bots: [],
  },
};

/** A Session that records the requests the route made of it and answers with `answer`. */
function session(answer: AppsAnswer = { ok: true, view: VIEW }) {
  const asked: AppsRequest[] = [];
  const origins: string[] = [];
  return {
    asked,
    origins,
    apps: async (request: AppsRequest, origin: string) => {
      asked.push(request);
      origins.push(origin);
      return answer;
    },
  };
}

const call = (method: string, path: string, body?: unknown) =>
  new Request(`https://agent.example/api/apps${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });

describe("the apps route", () => {
  it("takes the Settings screen's requests to the Session, with who made them", async () => {
    const workspace = session();
    const cases: [Request, string, AppsRequest][] = [
      [call("GET", ""), "", { op: "view" }],
      [
        call("POST", "/connectors", { kind: "github", credential: "ghp_x" }),
        "/connectors",
        { op: "add-connector", by: "ada", input: { kind: "github", credential: "ghp_x" } },
      ],
      [
        call("POST", "/connectors", {
          kind: "http",
          label: "Linear",
          host: "api.linear.app",
          credential: "lin_x",
          header: "Authorization",
        }),
        "/connectors",
        {
          op: "add-connector",
          by: "ada",
          input: {
            kind: "http",
            label: "Linear",
            host: "api.linear.app",
            credential: "lin_x",
            header: "Authorization",
          },
        },
      ],
      [
        call("DELETE", "/connectors/con_1"),
        "/connectors/con_1",
        { op: "remove-connector", id: "con_1" },
      ],
      [
        call("POST", "/mcp", { name: "docs", url: "https://mcp.docs.example/mcp" }),
        "/mcp",
        { op: "add-mcp", by: "ada", input: { name: "docs", url: "https://mcp.docs.example/mcp" } },
      ],
      [
        call("POST", "/mcp/mcp_1/refresh"),
        "/mcp/mcp_1/refresh",
        { op: "refresh-mcp", id: "mcp_1" },
      ],
      [call("DELETE", "/mcp/mcp_1"), "/mcp/mcp_1", { op: "remove-mcp", id: "mcp_1" }],
      [
        call("POST", "/logins", { site: "github.com", username: "ada", password: "pw" }),
        "/logins",
        {
          op: "save-login",
          by: "ada",
          input: { site: "github.com", username: "ada", password: "pw" },
        },
      ],
      [
        call("POST", "/forms/form_7", { value: "lin_x" }),
        "/forms/form_7",
        { op: "answer-form", id: "form_7", by: "ada", answer: { value: "lin_x" } },
      ],
      [
        call("POST", "/forms/form_7", { username: "ada", password: "pw" }),
        "/forms/form_7",
        { op: "answer-form", id: "form_7", by: "ada", answer: { username: "ada", password: "pw" } },
      ],
      [
        call("POST", "/forms/form_7", { decline: true }),
        "/forms/form_7",
        { op: "answer-form", id: "form_7", by: "ada", answer: { decline: true } },
      ],
      [
        call("POST", "/slack", { signingSecret: "8f742231b10e8888abcd99yyyzzz85a5" }),
        "/slack",
        {
          op: "set-slack",
          by: "ada",
          input: { signingSecret: "8f742231b10e8888abcd99yyyzzz85a5" },
        },
      ],
      [
        call("POST", "/slack", { bot: 3 }),
        "/slack",
        { op: "set-slack", by: "ada", input: { bot: 3 } },
      ],
      [call("DELETE", "/slack"), "/slack", { op: "remove-slack" }],
    ];
    for (const [request, path] of cases) {
      const response = await appsApi(request, workspace, "ada", path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual(VIEW);
    }
    expect(workspace.asked).toEqual(cases.map(([, , asked]) => asked));
    // The Slack events URL the screen shows is on the origin the person reached the workspace at.
    expect(new Set(workspace.origins)).toEqual(new Set(["https://agent.example"]));
  });

  it("refuses a request it cannot read without asking the Session, and says the Session's refusal", async () => {
    const workspace = session();
    for (const [request, path, status] of [
      [call("POST", "/connectors", { kind: "gitlab", credential: "x" }), "/connectors", 400],
      [call("POST", "/connectors", { kind: "github" }), "/connectors", 400],
      [call("POST", "/mcp", { url: "https://mcp.docs.example/mcp" }), "/mcp", 400],
      [call("POST", "/logins", { site: "github.com" }), "/logins", 400],
      [call("POST", "/forms/form_7", {}), "/forms/form_7", 400],
      [call("POST", "/slack", {}), "/slack", 400],
      [call("POST", "/slack", { bot: "main" }), "/slack", 400],
      [call("GET", "/slack"), "/slack", 405],
      [call("PUT", "/connectors"), "/connectors", 405],
      [call("POST", "/elsewhere", {}), "/elsewhere", 404],
    ] as const) {
      const response = await appsApi(request, workspace, "ada", path);
      expect(response.status).toBe(status);
    }
    expect(workspace.asked).toEqual([]);

    const refused = session({ ok: false, status: 503, error: "Set the Worker secret SECRETS_KEY" });
    const response = await appsApi(
      call("POST", "/connectors", { kind: "github", credential: "ghp_x" }),
      refused,
      "ada",
      "/connectors",
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Set the Worker secret SECRETS_KEY" });
  });

  it("matches the apps path and nothing beside it", () => {
    expect(appsRoute.exec("/api/apps")?.[1]).toBeUndefined();
    expect(appsRoute.exec("/api/apps/connectors/con_1")?.[1]).toBe("/connectors/con_1");
    expect(appsRoute.exec("/api/appstore")).toBeNull();
  });
});
