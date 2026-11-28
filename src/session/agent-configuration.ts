import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  type Harness,
} from "@earendil-works/pi-durable";
import type { Agent, StoredAgentRole } from "../chat.ts";
import { type ApprovedExtension, extensionToolsOf } from "../extensions.ts";
import { readPersonChat } from "../person-chat.ts";
import { isSlackThread } from "../slack.ts";
import { CONVERSATION_PAGE_SIZE } from "./host.ts";

/** Reconciles saved agents before the Harness resumes, without drafting markers on other conversations. */
export async function refreshStoredAgents(
  harness: Harness,
  agent: Pick<Agent, "refreshStoredAgent">,
  approvedExtensions: readonly ApprovedExtension[],
): Promise<void> {
  // Read committed markers outside the upgrade transaction. A snapshot takes the same Session lane.
  const records = await harness.commit(async (tx) => {
    const records: ConversationRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
      records.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return records;
  }, BACKGROUND_CONTEXT);
  const roles = new Map<ConversationId, StoredAgentRole>();
  for (const { id, owner, parent } of records) {
    if (id === ROOT_CONVERSATION_ID) continue;
    if (owner !== undefined && (await isSlackThread(harness, id, BACKGROUND_CONTEXT))) {
      roles.set(id, { kind: "slack" });
      continue;
    }
    if (parent !== undefined) {
      roles.set(id, { kind: "fork" });
      continue;
    }
    const chat =
      owner === undefined ? await readPersonChat(harness, id, BACKGROUND_CONTEXT) : undefined;
    if (chat === undefined) roles.set(id, { kind: "worker" });
    else if (chat.agent === undefined) roles.set(id, { kind: "main" });
    else
      roles.set(id, {
        kind: "template",
        template: chat.agent,
        extensionTools: extensionToolsOf(approvedExtensions, id),
      });
  }
  if (records.some(({ id }) => id === ROOT_CONVERSATION_ID))
    roles.set(ROOT_CONVERSATION_ID, { kind: "main" });

  await harness.commit(async (tx) => {
    for (const [id, role] of roles) await agent.refreshStoredAgent(tx, id, role);
  }, BACKGROUND_CONTEXT);
}
