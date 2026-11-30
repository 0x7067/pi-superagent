import { isRecord } from "./record.ts";

/**
 * What the model reads when the person denied a call (src/approvals.ts), and how the app tells a denied call from one
 * that failed: it shows the call as Denied, not as a failure, and leaves these words to the model.
 */
export const DENIED_CALL =
  "The person denied this, so it was not done. Do not try it again or ask about it until they send another message.";

/**
 * Why a call asks first. `question`: the bot asked the person something with `ask` (src/approvals.ts), and the answer
 * they type is the card's body. `extension`: the bot loads an extension it wrote (src/extensions.ts), and the card's
 * `code` is the code the person approves, or its change since they last approved it.
 */
const APPROVAL_KINDS = [
  "message",
  "action",
  "delete",
  "payment",
  "settings",
  "rule",
  "question",
  "extension",
] as const;

export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/** What an outward call would do, as its approval card shows it. */
export type ApprovalOperation = {
  readonly kind: ApprovalKind;
  /** The operation a rule names: `gh pr comment`, `send_email`. */
  readonly action: string;
  readonly target?: string;
  /** One sentence for the card. */
  readonly title: string;
  readonly inputs: readonly { readonly label: string; readonly value: string }[];
  /**
   * The message a person may edit before it goes: the argument that holds it, what the card calls it, and its text. It
   * is not among `inputs`.
   */
  readonly body?: { readonly field: string; readonly label: string; readonly text: string };
  /** Code the person reads whole before they allow it: the file, or a line diff (`+ `, `- `, `  `, `⋯`) when `diff`. */
  readonly code?: { readonly text: string; readonly diff: boolean };
};

export type ApprovalAnswer = "allow" | "always" | "deny";

export const isApprovalAnswer = (value: unknown): value is ApprovalAnswer =>
  value === "allow" || value === "always" || value === "deny";

/** The card of a parked call: what it would do, and what the person may answer. */
export type ApprovalCard = ApprovalOperation & {
  readonly tool: string;
  /** When the call parked to ask, in Unix milliseconds: a list says how long it has waited. Absent on older cards. */
  readonly askedAt?: number;
  /** When the call stops waiting: work no person is in. Absent, it waits for an answer. */
  readonly expiresAt?: number;
  /** Whether Always allow may save a rule: not for a change of the rules, and not against an Ask first rule. */
  readonly offerAlways: boolean;
};

/**
 * A newer server may send a kind this client does not know. Keep the task and omit its card.
 * A malformed card of a known kind makes the activity payload invalid.
 */
export function parseApprovalCard(value: unknown): ApprovalCard | undefined {
  const invalid = () => new Error("Activity task approval is invalid");
  if (!isRecord(value) || typeof value.kind !== "string") throw invalid();
  const kind = APPROVAL_KINDS.find((candidate) => candidate === value.kind);
  if (kind === undefined) return undefined;

  const { action, title, tool, offerAlways, target, askedAt, expiresAt, body, code } = value;
  if (
    typeof action !== "string" ||
    typeof title !== "string" ||
    typeof tool !== "string" ||
    typeof offerAlways !== "boolean" ||
    !Array.isArray(value.inputs) ||
    (target !== undefined && typeof target !== "string") ||
    (expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))) ||
    (askedAt !== undefined && (typeof askedAt !== "number" || !Number.isFinite(askedAt)))
  )
    throw invalid();

  const inputs = value.inputs.map((input: unknown) => {
    if (!isRecord(input) || typeof input.label !== "string" || typeof input.value !== "string")
      throw invalid();
    return { label: input.label, value: input.value };
  });
  let cardBody: ApprovalOperation["body"];
  if (body !== undefined) {
    if (
      !isRecord(body) ||
      typeof body.field !== "string" ||
      typeof body.label !== "string" ||
      typeof body.text !== "string"
    )
      throw invalid();
    cardBody = { field: body.field, label: body.label, text: body.text };
  }
  let cardCode: ApprovalOperation["code"];
  if (code !== undefined) {
    if (!isRecord(code) || typeof code.text !== "string" || typeof code.diff !== "boolean")
      throw invalid();
    cardCode = { text: code.text, diff: code.diff };
  }

  return {
    kind,
    action,
    ...(target === undefined ? {} : { target }),
    title,
    inputs,
    ...(cardBody === undefined ? {} : { body: cardBody }),
    ...(cardCode === undefined ? {} : { code: cardCode }),
    tool,
    ...(askedAt === undefined ? {} : { askedAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    offerAlways,
  };
}

/** The longest message a person's edit on an approval card may carry. */
export const MAX_APPROVAL_BODY_CHARACTERS = 20_000;

/**
 * A person's answer to an approval card, kept in the conversation of the call it answered (src/approvals.ts
 * `decideApproval`): the transcript keeps it as a quiet line, Allowed or Denied, with what was decided. A passive entry,
 * so it starts nothing and enters no model context, which reads the call's own result.
 */
export const APPROVAL_DECIDED_KIND = "app.approval-decided";
export type ApprovalDecided = {
  readonly decision: "allowed" | "denied";
  /**
   * Allowed with Always allow: an Allow rule was saved, so the same call no longer asks. A field of its own, so an
   * older app that knows only `allowed` and `denied` still draws the stamp.
   */
  readonly savedRule?: boolean;
  /** The card's sentence: what was decided. */
  readonly title: string;
  readonly at: number;
};
export function approvalDecided(entry: {
  readonly kind: string;
  readonly data?: unknown;
}): ApprovalDecided | undefined {
  if (
    entry.kind !== APPROVAL_DECIDED_KIND ||
    !isRecord(entry.data) ||
    (entry.data.decision !== "allowed" && entry.data.decision !== "denied") ||
    typeof entry.data.title !== "string" ||
    typeof entry.data.at !== "number"
  )
    return undefined;
  return {
    decision: entry.data.decision,
    title: entry.data.title,
    at: entry.data.at,
    ...(entry.data.savedRule === true ? { savedRule: true } : {}),
  };
}
