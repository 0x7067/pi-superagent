import { describe, expect, it } from "vitest";
import { IDENTITY_HEADER, withVerifiedIdentity } from "../src/auth.ts";
import { githubGrant, grantSentence, parseGrant, type Grant } from "../src/grant.ts";
import { parseClientCommand } from "../src/protocol.ts";
import { HOST_REQUEST_PREFIX } from "../src/request-ids.ts";

const grant = (overrides: Partial<Grant> = {}): Grant => ({
  source: "github",
  by: "alice",
  strength: "explicit",
  allowedBy: "allow",
  ...overrides,
});

describe("the grant sentence", () => {
  it("names who asked, where, and what let them in", () => {
    expect(grantSentence(grant())).toBe("Asked by alice on GitHub, allowed by the allow list");
    expect(grantSentence(grant({ allowedBy: "writer" }))).toBe(
      "Asked by alice on GitHub, allowed by write access",
    );
    expect(grantSentence(grant({ allowedBy: "bot" }))).toBe(
      "Asked by alice on GitHub, allowed by bot review",
    );
    expect(grantSentence(grant({ source: "slack" }))).toBe(
      "Asked by alice on Slack, allowed by the allow list",
    );
    expect(grantSentence(grant({ source: "chat", allowedBy: "access" }))).toBe(
      "Asked by alice on the chat, allowed by chat access",
    );
  });

  it("adds the label of the rule that started the work", () => {
    expect(grantSentence(grant({ label: "agent" }))).toBe(
      "Asked by alice on GitHub, allowed by the allow list (label agent)",
    );
  });

  it("says triage proposed an inferred request and who approved it", () => {
    expect(
      grantSentence(grant({ source: "chat", by: "dana@example.com", strength: "inferred" })),
    ).toBe("Proposed by triage, approved by dana@example.com on the chat");
    expect(
      grantSentence({ source: "github", by: "kim", strength: "inferred", allowedBy: "rule" }),
    ).toBe("Opened by kim on GitHub, started by triage under the team's rule");
    expect(
      grantSentence({
        source: "github",
        by: "github-actions",
        strength: "explicit",
        allowedBy: "rule",
      }),
    ).toBe("Asked by github-actions on GitHub, allowed by the team's rule");
  });

  it("says a fork came from another item's message", () => {
    const forked = grant({
      source: "chat",
      allowedBy: "access",
      fork: { item: "#7", conversationId: 2, entry: 12 },
    });
    expect(grantSentence(forked)).toBe("Forked by alice on the chat from #7 at message 12");
    expect(parseGrant(forked)).toEqual(forked);
    expect(parseGrant({ ...forked, fork: { item: "#7", conversationId: 2 } })).toBeUndefined();
  });

  it("reads a grant back and refuses anything else", () => {
    expect(parseGrant(grant({ label: "x" }))).toEqual(grant({ label: "x" }));
    expect(parseGrant({ source: "email" })).toBeUndefined();
    expect(parseGrant(null)).toBeUndefined();
  });

  it("records a bot review as a GitHub grant admitted by the bot", () => {
    expect(githubGrant("review-bot", "bot")).toEqual(grant({ by: "review-bot", allowedBy: "bot" }));
  });
});

describe("the verified identity header", () => {
  const sent = () =>
    new Request("https://agent.example/api/sessions/repo", {
      headers: { [IDENTITY_HEADER]: "forged@example.com", "X-Other": "kept" },
    });

  it("replaces a client-sent header with the Access email", () => {
    const request = withVerifiedIdentity(sent(), {
      ok: true,
      via: "access",
      email: "dana@example.com",
    });
    expect(request.headers.get(IDENTITY_HEADER)).toBe("dana@example.com");
    expect(request.headers.get("X-Other")).toBe("kept");
  });

  it("says admin token when the token authorized the request", () => {
    expect(
      withVerifiedIdentity(sent(), { ok: true, via: "token" }).headers.get(IDENTITY_HEADER),
    ).toBe("admin token");
  });

  it("drops the client's header when nobody was verified", () => {
    expect(
      withVerifiedIdentity(sent(), { ok: true, via: "access" }).headers.has(IDENTITY_HEADER),
    ).toBe(false);
  });
});

type Holder = { env: Record<string, string | undefined> };
type Frame = { session?: { workItems?: Array<{ grant?: Grant }> } };

describe("request ids a person may use", () => {
  const prompt = (requestId: string) =>
    JSON.stringify({ type: "prompt.submit", requestId, conversationId: 1, content: "Hi" });

  it("ends every host prefix with a colon", () => {
    for (const prefix of Object.values(HOST_REQUEST_PREFIX))
      expect(prefix.endsWith(":")).toBe(true);
  });

  it("refuses an id with a colon and accepts one without", () => {
    for (const id of ["subagent-final:7", "anything:else", ":"]) {
      expect(() => parseClientCommand(prompt(id))).toThrow("requestId may not contain a colon");
    }
    for (const id of [crypto.randomUUID(), "verify-3"]) {
      expect(parseClientCommand(prompt(id))).toMatchObject({ requestId: id });
    }
  });
});
