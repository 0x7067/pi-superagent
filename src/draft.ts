/**
 * A prepared image a draft holds: the file a person attached, in the host's durable store, as the message will read it.
 * A draft keeps the reference, not the bytes: the session's documents are no file host, and the file is already on the
 * device that attached it.
 */
export type DraftImage = {
  readonly path: string;
  readonly type: string;
  readonly name: string;
  readonly bytes: number;
};

/**
 * What a person was writing when they left, kept per person so a reload, a crash or another device finds it. The
 * conversation is part of it: a draft belongs to the chat it was written in, and reopening the app returns there.
 */
export type Draft = {
  readonly text: string;
  readonly quoteAuthor: string;
  readonly quoteText: string;
  readonly conversationId: number;
  readonly images: readonly DraftImage[];
};

/** The draft a person's snapshot carries: absent while they have written nothing. */
export const EMPTY_DRAFT: Draft = {
  text: "",
  quoteAuthor: "",
  quoteText: "",
  conversationId: 0,
  images: [],
};

/** Whether a draft holds nothing to restore. */
export const isDraftEmpty = (draft: Draft): boolean =>
  draft.text === "" &&
  draft.quoteAuthor === "" &&
  draft.quoteText === "" &&
  draft.images.length === 0;

type DraftWrite =
  | { readonly kind: "keep" }
  | { readonly kind: "clear" }
  | { readonly kind: "save"; readonly draft: Draft };

/** A scoped clear leaves drafts from other conversations alone. A legacy draft with no conversation can be cleared. */
export function planDraftWrite(input: {
  readonly draft: Draft;
  readonly currentConversation: number | undefined;
  readonly onlyConversation: number | undefined;
}): DraftWrite {
  const { draft, currentConversation, onlyConversation } = input;
  if (
    onlyConversation !== undefined &&
    currentConversation &&
    currentConversation !== onlyConversation
  ) {
    return { kind: "keep" };
  }
  return isDraftEmpty(draft) ? { kind: "clear" } : { kind: "save", draft };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An attachment reference has metadata only. The device owns the actual file. */
export function readDraftImage(value: unknown): DraftImage | undefined {
  if (!isRecord(value)) return undefined;
  const { path, type, name, bytes } = value;
  if (
    typeof path !== "string" ||
    typeof type !== "string" ||
    typeof name !== "string" ||
    typeof bytes !== "number"
  ) {
    return undefined;
  }
  return { path, type, name, bytes };
}

/** Documents and snapshots can omit fields. Restore the parts that still read. */
export function restoreDraft(value: unknown): Draft {
  if (!isRecord(value)) return EMPTY_DRAFT;
  const { text, quoteAuthor, quoteText, conversationId, images } = value;
  return {
    text: typeof text === "string" ? text : "",
    quoteAuthor: typeof quoteAuthor === "string" ? quoteAuthor : "",
    quoteText: typeof quoteText === "string" ? quoteText : "",
    conversationId:
      typeof conversationId === "number" && Number.isSafeInteger(conversationId)
        ? conversationId
        : 0,
    images: Array.isArray(images)
      ? images.flatMap((value) => {
          const image = readDraftImage(value);
          return image === undefined ? [] : [image];
        })
      : [],
  };
}
