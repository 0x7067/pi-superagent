import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, Harness } from "@earendil-works/pi-durable";
import { instanceSessionName } from "./instances.ts";
import type { InstanceId } from "./instances.ts";
import { sessionIndex, workspaceDirectory } from "./session-index.ts";
import { SandboxAssignment } from "./subagents.ts";
import { repoSessionName, type WorkspaceId, workspaceSessionName } from "./workspaces.ts";

/**
 * The Linux sandbox is retired (ADR 0001): only the work items ran in it, and they left the core. Nothing opens or
 * assigns one any more, but the conversations the work items ran in still name theirs (`SandboxAssignment` of kind
 * `linux`), the stored work-item document names them too, and each of those objects still holds its files. The
 * session destroys them as it opens, through the sandbox's own `destroy` (its container stops and its storage goes),
 * and then clears the assignment, so that the `LinuxSandbox` class can be deleted afterwards with nothing left that a
 * record names.
 *
 * The pass is idempotent: an assignment is cleared only after its sandbox was destroyed, a sandbox that fails stays
 * named for the next open, and destroying a destroyed sandbox does nothing.
 */

/** The reason a retired Linux sandbox is destroyed with. */
export const LINUX_RETIRED = "The Linux sandbox is retired";

/**
 * What one pass did: sandboxes destroyed, destroys that failed, and the records still naming a Linux sandbox it did not
 * destroy (its assignments not cleared, and the work-item document's sandboxes whose destroy failed).
 */
export type LinuxErasure = {
  readonly destroyed: number;
  readonly failed: number;
  readonly remaining: number;
};

/** The conversations whose stored assignment names a Linux sandbox, and the sandbox each names. */
async function linuxAssignments(
  harness: Harness,
  context: Context,
): Promise<{ readonly conversation: ConversationId; readonly id: string | undefined }[]> {
  const conversations = await harness.commit(async (tx) => {
    const ids: ConversationId[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, 100, cursor);
      ids.push(...page.items.map(({ id }) => id));
      cursor = page.next;
    } while (cursor !== undefined);
    return ids;
  }, context);
  const found: { conversation: ConversationId; id: string | undefined }[] = [];
  for (const conversation of conversations) {
    const assignment = await harness.snapshot(SandboxAssignment, conversation, context);
    if (assignment?.kind === "linux") found.push({ conversation, id: assignment.id });
  }
  return found;
}

/** How many of the session's stored assignments still name a Linux sandbox. */
export async function countLinuxAssignments(harness: Harness, context: Context): Promise<number> {
  return (await linuxAssignments(harness, context)).length;
}

/**
 * Destroys every Linux sandbox the session's records name — its Linux assignments, and `named`, the ones the stored
 * work-item document names — and clears each assignment whose sandbox is gone. Every other field of an assignment
 * stays: `historical` is what keeps a retired work item's conversation read-only.
 */
export async function eraseLinuxSandboxes(
  harness: Harness,
  named: readonly string[],
  destroy: (id: string) => Promise<void>,
  context: Context,
  onError: (id: string, error: unknown) => void = () => {},
): Promise<LinuxErasure> {
  const assigned = await linuxAssignments(harness, context);
  const ids = new Set<string>(named);
  for (const { id } of assigned) if (id !== undefined) ids.add(id);
  const gone = new Set<string>();
  let failed = 0;
  for (const id of ids) {
    try {
      await destroy(id);
      gone.add(id);
    } catch (error) {
      failed++;
      onError(id, error);
    }
  }
  const cleared = await harness.commit(async (tx) => {
    let count = 0;
    for (const { conversation } of assigned) {
      if ((await tx.conversation(conversation)) === undefined) continue;
      const assignment = await tx.doc(SandboxAssignment, conversation);
      // Read again inside the commit: only an assignment that still names a sandbox this pass destroyed is cleared.
      if (assignment.kind !== "linux") continue;
      if (assignment.id !== undefined && !gone.has(assignment.id)) continue;
      delete assignment.id;
      delete assignment.kind;
      count++;
    }
    return count;
  }, context);
  // A sandbox only the work-item document names has no assignment to keep it counted: its failed destroy is.
  const assignedIds = new Set(assigned.map(({ id }) => id));
  const unassigned = [...ids].filter((id) => !gone.has(id) && !assignedIds.has(id)).length;
  return { destroyed: gone.size, failed, remaining: assigned.length - cleared + unassigned };
}

/** One session's answer to the remaining-count read. */
export type LinuxSandboxCount = {
  /** Records the session still holds that name a Linux sandbox. */
  readonly remaining: number;
};

/** What `GET /api/linux-sandboxes` answers: every session this deployment lists, and the sum. */
export type LinuxSandboxReport = {
  readonly remaining: number;
  readonly sessions: readonly {
    readonly session: string;
    readonly remaining?: number;
    readonly error?: string;
    /** Why the session was not asked: it cannot hold a Linux record. */
    readonly skipped?: string;
  }[];
};

type ReportEnv = Pick<Env, "GITHUB_REPO" | "SESSION_INDEX"> & {
  readonly SESSIONS: {
    getByName(name: string): { linuxSandboxes(): Promise<LinuxSandboxCount> };
  };
};

/**
 * How many records still name a Linux sandbox, session by session: the served repository's session, every shared
 * instance and every workspace a person created, each opened (which runs its pass) and asked. The `LinuxSandbox` class
 * may be deleted once `remaining` is 0 and no session answered with an error.
 *
 * An instance whose setup never finished is not asked: its session refuses to open without the GitHub connection the
 * setup makes, and work items reached an instance only through that connection, so it holds no Linux record.
 */
export async function linuxSandboxReport(env: ReportEnv): Promise<LinuxSandboxReport> {
  const instances: readonly InstanceId[] =
    await env.SESSION_INDEX.getByName("instance-directory").instanceIds();
  const workspaces: readonly WorkspaceId[] = await workspaceDirectory(env).workspaceIds();
  const unfinished = new Set<string>();
  for (const id of instances) {
    const index = sessionIndex(env, id);
    try {
      if ((await index.setupResult()) === undefined || (await index.instanceGitHub()) === undefined)
        unfinished.add(instanceSessionName(id));
    } catch {
      // Not known to be unfinished: the session is asked below like any other, and answers or fails on its own row.
    }
  }
  const names = [
    ...(env.GITHUB_REPO === "" ? [] : [repoSessionName(env.GITHUB_REPO)]),
    ...instances.map(instanceSessionName),
    ...workspaces.map(workspaceSessionName),
  ];
  const sessions: LinuxSandboxReport["sessions"][number][] = [];
  let remaining = 0;
  for (const session of names) {
    if (unfinished.has(session)) {
      sessions.push({ session, skipped: "its setup never finished, so it never opened" });
      continue;
    }
    try {
      const count = await env.SESSIONS.getByName(session).linuxSandboxes();
      remaining += count.remaining;
      sessions.push({ session, remaining: count.remaining });
    } catch (error) {
      sessions.push({ session, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { remaining, sessions };
}
