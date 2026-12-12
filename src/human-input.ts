// The three adapters prepare different content. Only a newly admitted human message supersedes open decisions.
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  InboxDoc,
  type TaskId,
  type Harness,
  type Conversation,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { ApprovalDecision, DECISION_KEY, parkedApprovals } from "./approvals.ts";
import { SecureFormAnswered, Vault } from "./vault.ts";
import { admitPrompt } from "./prompt-identity.ts";

type Target = { id: TaskId; kind: "approval" | "form"; by: string };
const Dismissals = defineDoc<{ pending: Target[] }>({
  kind: "app.message-dismissals",
  version: 1,
  scope: "session",
  initial: () => ({ pending: [] }),
  checkpointWhen: (v) => v.pending.length === 0,
});

// Keep the attribution separate from the model-facing string. An abort can restore only messages still in the inbox.
export const Authors = defineDoc<{
  queued: { id: SubmissionId; person: string; prefix: number }[];
}>({
  kind: "app.queued-authors",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ queued: [] }),
  checkpointWhen: (v) => v.queued.length === 0,
});

export async function admitHumanInput(
  harness: Harness,
  conversation: Conversation,
  prompt: Parameters<typeof admitPrompt>[2],
  identity: string | undefined,
  context: Context,
  author: string,
  person: string | undefined,
) {
  let fresh = false;
  const id = await admitPrompt(harness, conversation, prompt, identity, context, {
    keep: !person,
    prepare: async (tx) => {
      const cards = await parkedApprovals(tx, conversation.id);
      const forms = (await tx.doc(Vault)).forms.filter((f) => f.conversationId === conversation.id);
      if (cards.length || forms.length) {
        const state = await tx.doc(Dismissals);
        for (const card of cards)
          state.pending.push({ kind: "approval", id: card.taskId, by: author });
        for (const form of forms)
          state.pending.push({ kind: "form", id: form.taskId as TaskId, by: author });
      }
      return async (id) => {
        fresh = true;
        if (!person) return;
        const inbox = await tx.doc(InboxDoc, conversation.id);
        const authors = await tx.doc(Authors, conversation.id);
        const waiting = new Set(inbox.items.map((item) => item.id));
        authors.queued = authors.queued.filter((q) => waiting.has(q.id));
        if (waiting.has(id)) authors.queued.push({ id, person, prefix: author.length + 3 });
      };
    },
  });
  await flushDismissals(harness, context);
  return { id, fresh };
}

// Signal delivery reads a task and cannot follow a submission table write in the same transaction.
// Capture exact tasks on admission and replay only their idempotent signals after a restart.
export async function flushDismissals(harness: Harness, context: Context) {
  const batch = (await harness.snapshot(Dismissals, context))?.pending ?? [];
  if (!batch.length) return;
  for (const target of batch) {
    if (target.kind === "approval")
      await harness.signal(
        target.id,
        ApprovalDecision,
        DECISION_KEY,
        { decision: "dismissed", by: target.by },
        context,
      );
    else
      await harness.signal(
        target.id,
        SecureFormAnswered,
        "answer",
        { outcome: "dismissed" },
        context,
      );
  }
  const sent = new Set(batch.map((t) => t.id));
  await harness.commit(async (tx) => {
    const state = await tx.doc(Dismissals);
    state.pending = state.pending.filter((t) => !sent.has(t.id));
  }, context);
}
