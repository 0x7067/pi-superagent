import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index.ts";
import { parseServerEventEnvelope, REPOSITORY_RESET_CLOSE } from "../src/protocol.ts";
import { repoSessionName } from "../src/workspaces.ts";
import { uniqueName } from "./names.ts";

it("only an admin bearer can reset the exact served repository with an idempotency key", async () => {
  const repo = "acme/agent";
  const requestId = crypto.randomUUID();
  const calls: { name: string; id: string }[] = [];
  const hosted = {
    ...env,
    AUTH: "required",
    ADMIN_TOKEN: "test-reset-admin",
    GITHUB_REPO: repo,
    SESSIONS: {
      getByName: (name: string) => ({
        resetRepository(repository: string, id: string) {
          expect(repository).toBe(repo);
          calls.push({ name, id });
          return Promise.resolve(true);
        },
      }),
    } as unknown as Env["SESSIONS"],
  };
  const request = (body: object, token?: string, query = "") =>
    new Request(`https://agent.example/api/sessions/repo/reset${query}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    });

  const reset = { repository: repo, requestId };
  expect((await worker.fetch(request(reset), hosted)).status).toBe(401);
  expect(
    (await worker.fetch(request(reset, undefined, "?token=test-reset-admin"), hosted)).status,
  ).toBe(403);
  expect(
    (
      await worker.fetch(
        request({ ...reset, repository: "acme/other" }, "test-reset-admin"),
        hosted,
      )
    ).status,
  ).toBe(400);
  expect(
    (await worker.fetch(request({ ...reset, requestId: "" }, "test-reset-admin"), hosted)).status,
  ).toBe(400);
  expect(calls).toEqual([]);
  const accepted = await worker.fetch(request(reset, "test-reset-admin"), hosted);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ reset: true });
  expect(calls).toEqual([{ name: "repo:acme/agent", id: requestId }]);
});

it("reopens Main and keeps new settings on retry of the same repository reset", async () => {
  const repository = `acme/${uniqueName("reset")}`;
  const requestId = crypto.randomUUID();
  const hosted = {
    ...env,
    AUTH: "required",
    ADMIN_TOKEN: "test-reset-admin",
    GITHUB_REPO: repository,
  };
  const stub = env.SESSIONS.getByName(repoSessionName(repository));
  const reset = () =>
    worker.fetch(
      new Request("https://agent.example/api/sessions/repo/reset", {
        method: "POST",
        body: JSON.stringify({ repository, requestId }),
        headers: { Authorization: "Bearer test-reset-admin" },
      }),
      hosted,
    );
  const connect = async () => {
    const response = await worker.fetch(
      new Request("https://agent.example/api/sessions/repo?username=kim", {
        headers: { Upgrade: "websocket", Authorization: "Bearer test-reset-admin" },
      }),
      hosted,
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const snapshot = new Promise<
      Extract<ReturnType<typeof parseServerEventEnvelope>, { type: "session.snapshot" }>
    >((resolve) => {
      const listener = (message: MessageEvent) => {
        const event = parseServerEventEnvelope(message.data);
        if (event.type !== "session.snapshot") return;
        socket.removeEventListener("message", listener);
        resolve(event);
      };
      socket.addEventListener("message", listener);
    });
    const closed = new Promise<string>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.reason), { once: true });
    });
    socket.accept();
    const event = await snapshot;
    return { socket, session: event.session, closed };
  };

  expect(await stub.setConfigOverride({ text: "record: true", by: "before reset" })).toMatchObject({
    ok: true,
  });
  const old = await connect();
  expect(old.session.config?.by).toBe("before reset");
  expect(old.session.resetId).toBeUndefined();
  expect((await reset()).status).toBe(200);
  expect(await old.closed).toBe(REPOSITORY_RESET_CLOSE);

  await evictDurableObject(stub);
  const legacy = await worker.fetch(
    new Request("https://agent.example/api/sessions/repo?username=kim", {
      headers: {
        Upgrade: "websocket",
        Authorization: "Bearer test-reset-admin",
        Origin: "https://agent.example",
      },
    }),
    hosted,
  );
  expect(legacy.status).toBe(101);
  const legacySocket = legacy.webSocket!;
  const legacyClosed = new Promise<string>((resolve) => {
    legacySocket.addEventListener("close", (event) => resolve(event.reason), { once: true });
  });
  legacySocket.accept();
  expect(await legacyClosed).toBe(REPOSITORY_RESET_CLOSE);
  const reopened = await connect();
  expect(reopened.session.conversations.map(({ id }) => id)).toEqual([1]);
  expect(reopened.session.config).toBeUndefined();
  expect(reopened.session.resetId).toBe(requestId);
  reopened.socket.close(1000, "test complete");
  expect(await stub.setConfigOverride({ text: "record: true", by: "after reset" })).toMatchObject({
    ok: true,
  });
  expect((await reset()).status).toBe(200);
  await evictDurableObject(stub);
  const retried = await connect();
  expect(retried.session.resetId).toBe(requestId);
  expect(retried.session.config?.by).toBe("after reset");
  retried.socket.close(1000, "test complete");
});
