import { deleteTemplatesFrom, templateStore } from "../template-store.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, Harness } from "@earendil-works/pi-durable";
import { computerId } from "../workspaces.ts";
import { PersonChat } from "../person-chat.ts";
import { WORKSPACE_DELETED_CLOSE } from "../protocol.ts";
import type { OutsideReach } from "../reach.ts";
import type { BrowserComputer } from "../sandbox/browser.ts";
import type { SandboxKind, SandboxProvider } from "../sandbox/port.ts";
import { type SessionIndex, sessionIndex } from "../session-index.ts";
import { SandboxAssignment } from "../subagents.ts";
import { CONVERSATION_PAGE_SIZE } from "./host.ts";

/** Kept until the last release succeeds, so a reopened workspace can finish erasure without opening its Harness. */
const ERASURE = "workspace-erasure";

type Erasure = {
  readonly resetId?: string;
  readonly sandboxes: readonly { readonly id: string; readonly kind: SandboxKind }[];
  readonly templates: readonly string[];
};

export const readErasure = (
  storage: Pick<DurableObjectStorage, "get">,
): Promise<Erasure | undefined> => storage.get<Erasure>(ERASURE);

/**
 * Records the resources that only the workspace's own documents name. External access must already be sealed.
 * Sandbox assignments are committed before the workspace reaches them, and the Harness must still be open to read
 * them. Templates written while the Harness drains are also removed by their source during release.
 */
export async function recordErasure(
  harness: Harness,
  storage: Pick<DurableObjectStorage, "deleteAlarm" | "put">,
  stopRuntime: () => Promise<void>,
  resetId?: string,
): Promise<Erasure> {
  const conversations = await harness.commit(async (tx) => {
    const ids: ConversationId[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
      ids.push(...page.items.map(({ id }) => id));
      cursor = page.next;
    } while (cursor !== undefined);
    return ids;
  }, BACKGROUND_CONTEXT);
  const sandboxes = new Map<string, SandboxKind>();
  const templates = new Set<string>();
  for (const id of conversations) {
    const assignment = await harness.snapshot(SandboxAssignment, id, BACKGROUND_CONTEXT);
    if (assignment?.id !== undefined && assignment.shared !== true)
      sandboxes.set(assignment.id, assignment.kind ?? "nimbus");
    const shared = (await harness.snapshot(PersonChat, id, BACKGROUND_CONTEXT))?.shared;
    if (shared !== undefined) templates.add(shared);
  }
  const erasure = {
    sandboxes: [...sandboxes].map(([id, kind]) => ({ id, kind })),
    templates: [...templates],
    ...(resetId === undefined ? {} : { resetId }),
  };
  await stopRuntime();
  await storage.deleteAlarm();
  await storage.put(ERASURE, erasure);
  return erasure;
}

type ErasureHost = {
  readonly env: Pick<Env, "SESSION_INDEX"> & {
    readonly BROWSER: DurableObjectNamespace<BrowserComputer>;
  };
  readonly storage: Pick<DurableObjectStorage, "deleteAlarm" | "deleteAll" | "setAlarm">;
  readonly sessionName: string;
  readonly sessionKey: string;
  readonly index: Pick<DurableObjectStub<SessionIndex>, "erase" | "completeRepositoryReset">;
  readonly reach: Pick<OutsideReach, "settled">;
  readonly sandboxes: () => SandboxProvider;
};

/** Releases outside resources before deleting the journal. Returns whether to reopen a reset repository workspace. */
export async function finishErasure(erasure: Erasure, host: ErasureHost): Promise<boolean> {
  const { env, index, sessionName, storage } = host;
  const templates = templateStore(env);
  // Public links and mail stop first, even when the computer cannot yet be released.
  for (const code of erasure.templates) await templates.delete(code);
  await deleteTemplatesFrom(env, sessionName);
  await sessionIndex(env).forgetEmailAddress(sessionName);
  if (erasure.resetId === undefined) await index.erase();

  await host.reach.settled();
  const sandboxes = host.sandboxes();
  // The former Linux class went away with its storage.
  for (const { id, kind } of erasure.sandboxes)
    if (kind !== "linux") await sandboxes(id).destroy(WORKSPACE_DELETED_CLOSE);
  const computer = computerId(host.sessionKey);
  await sandboxes(computer).destroy(WORKSPACE_DELETED_CLOSE);
  await env.BROWSER.getByName(computer).reset();

  // Write the receipt first. A retry still finishes a reset whose erasure record survived.
  if (erasure.resetId !== undefined)
    await index.completeRepositoryReset(sessionName, erasure.resetId);
  await storage.deleteAlarm();
  await storage.deleteAll();
  if (erasure.resetId === undefined) return false;
  await storage.setAlarm(Date.now() + 1000);
  return true;
}
