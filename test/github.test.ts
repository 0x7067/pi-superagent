import { describe, expect, it } from "vitest";
import { githubClient } from "../src/github/client.ts";

describe("one read of the API root, which is what the gh path reads through", () => {
  /** A client whose fetch answers from a script and records every URL it was asked for. */
  const reading = (answer: (url: string, init?: RequestInit) => Response) => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const client = githubClient({
      token: "token",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return answer(String(url), init);
      },
    });
    return { client, calls };
  };

  it("reads a path at the API root with the bot's token, and answers with GitHub's own status and body", async () => {
    const { client, calls } = reading(() => Response.json({ total_count: 1 }));

    expect(await client.api("/repos/acme/widgets/actions/runs?per_page=2")).toEqual({
      status: 200,
      body: '{"total_count":1}',
    });
    expect(calls[0]?.url).toBe("https://api.github.com/repos/acme/widgets/actions/runs?per_page=2");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer token");
  });

  it("answers a path GitHub refuses with its status and words, rather than throwing", async () => {
    const { client } = reading(() => Response.json({ message: "Not Found" }, { status: 404 }));
    expect(await client.api("/repos/acme/widgets/commits/nope")).toEqual({
      status: 404,
      body: '{"message":"Not Found"}',
    });

    const limited = reading(
      () =>
        new Response("You have exceeded a secondary rate limit", {
          status: 429,
          headers: { "Retry-After": "30" },
        }),
    );
    const answer = await limited.client.api("/repos/acme/widgets/actions/runs");
    expect(answer.status).toBe(429);
    expect(answer.body).toContain("secondary rate limit");
  });

  it("returns a text body as it is, which is what a job's log is", async () => {
    const { client } = reading(() => new Response("RUN v3.2.4\nFAIL test/one.test.ts\n"));
    expect(await client.api("/repos/acme/widgets/actions/jobs/12/logs")).toEqual({
      status: 200,
      body: "RUN v3.2.4\nFAIL test/one.test.ts\n",
    });
  });

  it("names the next page GitHub reports in its Link header, so a caller can follow it", async () => {
    const { client } = reading(
      () =>
        new Response(JSON.stringify([{ id: 1 }]), {
          headers: {
            link: '<https://api.github.com/repos/acme/widgets/x?page=2>; rel="next", <https://api.github.com/repos/acme/widgets/x?page=9>; rel="last"',
          },
        }),
    );
    expect(await client.api("/repos/acme/widgets/x")).toEqual({
      status: 200,
      body: '[{"id":1}]',
      next: "/repos/acme/widgets/x?page=2",
    });
  });

  it("holds no next page when GitHub names none", async () => {
    const { client } = reading(() => Response.json([{ id: 1 }]));
    expect(await client.api("/repos/acme/widgets/x")).toEqual({
      status: 200,
      body: '[{"id":1}]',
    });
  });

  it("names a connection that failed before any answer as a failure to ask again, not an empty result", async () => {
    const cause = new TypeError("network connection lost");
    const client = githubClient({
      token: "token",
      fetch: async () => {
        throw cause;
      },
    });
    const failure: unknown = await client
      .api("/repos/acme/widgets")
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: "The GitHub connection failed before a response arrived",
      cause,
    });
  });
});
