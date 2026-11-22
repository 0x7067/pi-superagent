import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDoc,
  defineExtension,
  Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { issuePersonToken } from "../src/auth.ts";
import worker from "../src/index.ts";
import { LINUX_RETIRED } from "../src/linux-erasure.ts";
import { workspaceDirectory } from "../src/session-index.ts";
import { Anchor, SandboxAssignment } from "../src/subagents.ts";
import {
  isWorkspaceId,
  repoSessionName,
  type WorkspaceOwner,
  workspaceSessionName,
} from "../src/workspaces.ts";
import { uniqueName } from "./names.ts";

const context = BACKGROUND_CONTEXT;

/** The work items' document as an older version stored it; only the fields the erasure reads. */
const StoredWorkItems = defineDoc<{
  items: Record<string, { conversationId: number; sandboxId: string; sandbox?: string }>;
}>({
  kind: "app.work-items",
  version: 3,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => false,
});

type FakeLinux = {
  destroyed(): Promise<string[] | undefined>;
  unavailable(on: boolean): Promise<void>;
};
const linux = (id: string) => env.LINUX_SANDBOX.getByName(id) as unknown as FakeLinux;
const nimbus = (id: string) =>
  env.NIMBUS_SESSION.getByName(`superagent:agent:${id}`) as unknown as {
    destroyed(): Promise<string | undefined>;
  };

/**
 * A session that ran work items before the Linux sandbox was retired: two of their conversations name a Linux sandbox
 * each (one closed as history, one not), the work-item document names a third whose conversation is gone, and a
 * subagent's conversation runs on Nimbus.
 */
async function seededSession(prefix: string, name = repoSessionName(`acme/${uniqueName(prefix)}`)) {
  const stub = env.SESSIONS.getByName(name);
  const box = { history: uniqueName("box"), open: uniqueName("box"), orphan: uniqueName("box") };
  const nimbusBox = uniqueName("nimbus");
  const conversations = await runInDurableObject(stub, async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const registry = createRegistry();
    registry.install(defineExtension({ name: "subagents", tasks: [Anchor] }));
    const harness = await Harness.open(
      await openDurableObjectSqliteStorage(state.storage),
      { models: createModels(), registry },
      context,
    );
    try {
      await harness.root(context);
      const seeded = await harness.commit(async (tx) => {
        const owner = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
        });
        const owned = { ownership: { kind: "task", taskId: owner } } as const;
        const history = await tx.createConversation(owned);
        const open = await tx.createConversation(owned);
        const subagent = await tx.createConversation(owned);
        Object.assign(await tx.doc(SandboxAssignment, history.id), {
          id: box.history,
          kind: "linux",
          github: true,
          historical: true,
        });
        Object.assign(await tx.doc(SandboxAssignment, open.id), { id: box.open, kind: "linux" });
        (await tx.doc(SandboxAssignment, subagent.id)).id = nimbusBox;
        const items = (await tx.doc(StoredWorkItems)).items;
        items["1"] = { conversationId: history.id, sandboxId: box.history, sandbox: "linux" };
        items["2"] = { conversationId: 9_999, sandboxId: box.orphan, sandbox: "linux" };
        items["3"] = { conversationId: 9_998, sandboxId: nimbusBox, sandbox: "nimbus" };
        return { history: history.id, open: open.id, subagent: subagent.id };
      }, context);
      return seeded;
    } finally {
      await harness.close(context);
    }
  });
  // The records stand for ones an older version stored, which had no pass and so no mark that it finished.
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.delete("linux-sandboxes-erased"),
  );
  await evictDurableObject(stub);
  const assignment = (id: number) =>
    runInDurableObject(stub, async (_instance, state) => {
      const harness = await Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        { models: createModels(), registry: createRegistry() },
        context,
      );
      try {
        return await harness.snapshot(SandboxAssignment, id as never, context);
      } finally {
        await harness.close(context);
      }
    });
  return { name, stub, box, nimbusBox, conversations, assignment };
}

describe("retired Linux sandboxes", () => {
  /**
   * Spec: when a session opens, every Linux sandbox its records name is destroyed through the sandbox's own destroy,
   * and every assignment naming one is cleared; nothing else changes, and a second open destroys nothing more.
   */
  it("destroys every Linux sandbox a session names as it opens, once", async () => {
    const world = await seededSession("linux-erase");

    expect(await world.stub.linuxSandboxes()).toEqual({ remaining: 0 });
    for (const id of Object.values(world.box))
      expect(await linux(id).destroyed()).toEqual([LINUX_RETIRED]);
    // The Nimbus sandbox a subagent runs on is not a Linux one, and stays.
    expect(await nimbus(world.nimbusBox).destroyed()).toBeUndefined();

    // A cleared assignment keeps what is not the sandbox's: history stays read-only.
    await evictDurableObject(world.stub);
    expect(await world.assignment(world.conversations.history)).toEqual({
      github: true,
      historical: true,
    });
    expect(await world.assignment(world.conversations.open)).toEqual({});
    expect(await world.assignment(world.conversations.subagent)).toEqual({ id: world.nimbusBox });

    // Opened again, the session finds nothing left and destroys nothing a second time.
    expect(await world.stub.linuxSandboxes()).toEqual({ remaining: 0 });
    for (const id of Object.values(world.box))
      expect(await linux(id).destroyed()).toEqual([LINUX_RETIRED]);
  });

  /**
   * Spec: a sandbox whose destroy fails stays named, and counted, until a later open destroys it: one an assignment
   * names, and one only the work-item document names.
   */
  it("counts a sandbox it could not destroy, and destroys it at a later open", async () => {
    const world = await seededSession("linux-erase-fails");
    await linux(world.box.open).unavailable(true);
    await linux(world.box.orphan).unavailable(true);

    expect(await world.stub.linuxSandboxes()).toEqual({ remaining: 2 });
    expect(await linux(world.box.open).destroyed()).toBeUndefined();
    expect(await linux(world.box.orphan).destroyed()).toBeUndefined();
    expect(await linux(world.box.history).destroyed()).toEqual([LINUX_RETIRED]);
    await evictDurableObject(world.stub);
    expect(await world.assignment(world.conversations.open)).toEqual({
      id: world.box.open,
      kind: "linux",
    });

    await linux(world.box.open).unavailable(false);
    await linux(world.box.orphan).unavailable(false);
    await evictDurableObject(world.stub);
    expect(await world.stub.linuxSandboxes()).toEqual({ remaining: 0 });
    expect(await linux(world.box.open).destroyed()).toEqual([LINUX_RETIRED]);
    expect(await linux(world.box.orphan).destroyed()).toEqual([LINUX_RETIRED]);
  });

  it("deletes a workspace after its Linux sandboxes are gone and the Linux service is unavailable", async () => {
    const id = crypto.randomUUID();
    if (!isWorkspaceId(id)) throw new Error("Expected a workspace UUID");
    const owner = "test@example.com" as WorkspaceOwner;
    const directory = workspaceDirectory(env);
    await directory.createWorkspace(
      owner,
      id,
      "Test workspace",
      Date.parse("2026-11-21T12:00:00Z"),
    );
    const world = await seededSession("linux-deleted", workspaceSessionName(id));
    expect(await world.stub.linuxSandboxes()).toEqual({ remaining: 0 });
    for (const id of Object.values(world.box)) await linux(id).unavailable(true);

    expect(await directory.deleteWorkspace(owner, id)).toBe("deleted");

    for (const id of Object.values(world.box))
      expect(await linux(id).destroyed()).toEqual([LINUX_RETIRED]);
    expect(await nimbus(world.nimbusBox).destroyed()).toBe("This workspace was deleted");
  });

  /** Spec: an operator reads how many Linux records remain across the deployment's sessions before deleting the class. */
  it("reports what remains in every session, to the admin token only", async () => {
    const world = await seededSession("linux-report");
    const repo = world.name.slice("repo:".length);
    // A retired shared instance still to be erased, whose setup never finished: it never ran a work item.
    const abandoned = crypto.randomUUID();
    await runInDurableObject(
      env.SESSION_INDEX.getByName("instance-directory"),
      (_instance, state) => {
        state.storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL)",
        );
        state.storage.sql.exec("INSERT INTO instances VALUES (?, ?, ?)", abandoned, "someone", 0);
      },
    );
    await linux(world.box.open).unavailable(true);
    const read = (init?: RequestInit, extra: Partial<Env> = {}) =>
      worker.fetch(new Request("https://example.com/api/linux-sandboxes", init), {
        ...env,
        GITHUB_REPO: repo,
        ...extra,
      });

    const before = await read();
    expect(before.status).toBe(200);
    const report = (await before.json()) as {
      remaining: number;
      sessions: { session: string; remaining?: number }[];
    };
    expect(report.remaining).toBeGreaterThanOrEqual(1);
    expect(report.sessions).toContainEqual({ session: world.name, remaining: 1 });
    // Asked like any session: it opens only to be erased, and names no Linux sandbox.
    expect(report.sessions).toContainEqual({ session: `instance:${abandoned}`, remaining: 0 });

    await linux(world.box.open).unavailable(false);
    await evictDurableObject(world.stub);
    const after = (await (await read()).json()) as typeof report;
    expect(after.sessions).toContainEqual({ session: world.name, remaining: 0 });

    expect((await read({ method: "POST" })).status).toBe(405);
    // With sign-in on, a signed-in person is refused and the admin token answered.
    const secrets = {
      AUTH: "on",
      ADMIN_TOKEN: "the-admin-token",
      PERSON_TOKEN_SECRET: "the-person-secret",
    } as Partial<Env>;
    // Issued at a fixed instant in 2100, so it has not expired whenever the test runs.
    const { token } = await issuePersonToken(
      { PERSON_TOKEN_SECRET: "the-person-secret", SESSION_INDEX: env.SESSION_INDEX },
      "someone@example.com",
      4_102_444_800,
    );
    const person = await read({ headers: { Authorization: `Bearer ${token}` } }, secrets);
    expect(person.status).toBe(403);
    const admin = await read({ headers: { Authorization: "Bearer the-admin-token" } }, secrets);
    expect(admin.status).toBe(200);
  });
});
