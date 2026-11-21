import { defineDocFamily, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { type Draft, EMPTY_DRAFT, isDraftEmpty } from "./protocol.ts";

/** An image a draft holds, as a document stores it: plain JSON, with no reader's types in the way. */
type StoredDraftImage = { path: string; type: string; name: string; bytes: number };

/** The old family used unverified display names; its records cannot be attributed to a person. */
export const DRAFT_KIND = "app.draft.person";

/**
 * One person's unfinished message: the words, the quote it answers, the conversation it belongs to and the images it
 * attached, keyed by the person rather than the conversation so that leaving one chat and returning to it finds the
 * draft still there. The images are references into the app's own durable store: the session holds no files, and an
 * image whose file has gone restores without it.
 */
const Drafts = defineDocFamily<
  {
    text?: string;
    quoteAuthor?: string;
    quoteText?: string;
    conversationId?: number;
    images?: StoredDraftImage[];
  },
  null
>({
  kind: DRAFT_KIND,
  family: true,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/**
 * The draft a person left, read without touching it: a `tx.doc` read would create an empty document for every person
 * who has never written one.
 */
export async function readDraft(
  harness: Pick<Harness, "snapshot">,
  person: string,
  context: Context,
): Promise<Draft | undefined> {
  const stored = await harness.snapshot(Drafts, person, context);
  if (stored === undefined) return undefined;
  const draft: Draft = {
    text: stored.text ?? "",
    quoteAuthor: stored.quoteAuthor ?? "",
    quoteText: stored.quoteText ?? "",
    conversationId: stored.conversationId ?? 0,
    images: (stored.images ?? []).map((image) => ({
      path: image.path,
      type: image.type,
      name: image.name,
      bytes: image.bytes,
    })),
  };
  return isDraftEmpty(draft) ? undefined : draft;
}

/**
 * Stores what a person is writing. A save of nothing is a clear: a person who empties the composer leaves no draft
 * behind, and one who sends a message has it cleared by the send.
 */
export async function writeDraft(
  tx: Tx,
  person: string,
  draft: Draft,
  onlyConversation?: number,
): Promise<void> {
  const stored = await tx.doc(Drafts, person, null);
  if (
    onlyConversation !== undefined &&
    stored.conversationId &&
    stored.conversationId !== onlyConversation
  )
    return;
  const empty = isDraftEmpty(draft);
  stored.text = empty ? undefined : draft.text;
  stored.quoteAuthor = empty ? undefined : draft.quoteAuthor;
  stored.quoteText = empty ? undefined : draft.quoteText;
  stored.conversationId = empty ? undefined : draft.conversationId;
  stored.images = empty
    ? undefined
    : draft.images.map((image) => ({
        path: image.path,
        type: image.type,
        name: image.name,
        bytes: image.bytes,
      }));
}

/** Ends a person's draft: they sent it, or emptied the composer. */
export async function clearDraft(tx: Tx, person: string, conversationId?: number): Promise<void> {
  await writeDraft(tx, person, EMPTY_DRAFT, conversationId);
}
