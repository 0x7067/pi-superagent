import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc,
  type ConversationId,
  type Harness,
  type Tx,
  InboxDoc,
} from "@earendil-works/pi-durable";
import { Authors } from "./human-input.ts";
import { queuedInputs } from "./protocol.ts";

// A conversation deletion removes its returns, a branch never inherits them.
const Returns = defineDoc<{
  items: { person: string; id: number; text: string; images: { type: string; data: string }[] }[];
}>({
  kind: "app.unsent",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: (v) => v.items.length === 0,
});

export async function withdrawMessages(tx: Tx, id: ConversationId) {
  const inbox = await tx.doc(InboxDoc, id);
  const authors = await tx.doc(Authors, id);
  const queued = new Map(queuedInputs(inbox).map((q) => [q.submissionId, q]));
  for (const item of inbox.items) {
    if (item.mode === "write" || item.onAbort === "keep") continue;
    const owner = authors.queued.find((q) => q.id === item.id);
    const message = queued.get(item.id);
    // Host inputs, legacy clients and guests have no private recovery destination.
    if (!owner || !message) {
      item.onAbort = "keep";
      continue;
    }
    const returns = await tx.doc(Returns, id);
    returns.items.push({
      person: owner.person,
      id: item.id,
      text: message.text.slice(owner.prefix),
      images: [...message.images],
    });
  }
  authors.queued = [];
}

export async function nextReturn(h: Harness, id: ConversationId, person: string) {
  const item = (await h.snapshot(Returns, id, BACKGROUND_CONTEXT))?.items.find(
    (m) => m.person === person,
  );
  return item && { id: item.id, text: item.text, images: item.images };
}

export async function acknowledgeReturn(
  tx: Tx,
  id: ConversationId,
  person: string,
  submission: number,
) {
  const state = await tx.doc(Returns, id);
  state.items = state.items.filter((m) => m.person !== person || m.id !== submission);
}
