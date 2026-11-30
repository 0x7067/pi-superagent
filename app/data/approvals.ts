import type { Result, Sources } from "../app.contract.d.ts";
import {
  disconnected,
  type CommandAcknowledgements,
} from "../shared/client/command-acknowledgements.ts";
import {
  isApprovalAnswer,
  MAX_APPROVAL_BODY_CHARACTERS,
  type ActivityGraph,
  type ApprovalCard,
  type SecureFormSummary,
} from "../shared/protocol.ts";

/** A call parked at the approvals gate, as the activity graph carries it, oldest first. */
type ParkedCall = {
  readonly taskId: number;
  readonly conversationId: number;
  readonly card: ApprovalCard;
};

const parkedCalls = (activity: ActivityGraph | undefined): ParkedCall[] =>
  Object.values(activity?.tasks ?? {})
    .flatMap((task) =>
      task.approval === undefined
        ? []
        : [
            {
              taskId: task.id,
              conversationId: task.conversationId,
              card: task.approval,
            },
          ],
    )
    .toSorted((a, b) => a.taskId - b.taskId);

/**
 * What a card's heading says: a message is a draft that waits to be sent, a question waits for an answer, anything else
 * an action that waits.
 */
const approvalHeading = (card: ApprovalCard): string =>
  card.kind === "message"
    ? "Needs approval · Draft"
    : card.kind === "question"
      ? "Question"
      : card.kind === "settings"
        ? "Change Auto Review"
        : card.kind === "extension"
          ? "Needs approval · Extension"
          : "Needs approval";

/** What a Secure Form asks for, as its card and Needs you name it. */
const formTitle = (form: SecureFormSummary): string =>
  form.kind === "login" ? `Sign-in for ${form.host}` : form.label;

/**
 * The calls a person may answer from the list in one tap, as the card's Allow and Deny would: a question needs their
 * words, and an extension, a deletion, a payment or a change of the rules is read on its card first.
 */
const QUICK_KINDS: ReadonlySet<ApprovalCard["kind"]> = new Set(["message", "action", "rule"]);

/**
 * What waits for the person: the calls parked on their answer, then the Secure Forms a bot waits on. The work behind
 * each is stopped until they answer.
 */
const needsOf = (
  parked: readonly ParkedCall[],
  forms: readonly SecureFormSummary[],
): Result<"follow">["needs"] => [
  ...parked.map(({ taskId, conversationId, card }) => ({
    key: `a-${taskId}`,
    sentence: card.title,
    sub: approvalHeading(card),
    conversationId,
    searchText: `${card.title} ${card.action} ${card.target ?? ""}`.toLowerCase(),
    taskId,
    preview: card.body?.text ?? card.inputs[0]?.value ?? "",
    quick: QUICK_KINDS.has(card.kind),
    draft: card.kind === "message",
    at: card.askedAt ?? 0,
  })),
  ...forms.map((form) => ({
    key: `f-${form.id}`,
    sentence: formTitle(form),
    sub: "Secure form",
    conversationId: form.conversationId,
    searchText: `${formTitle(form)} ${form.host} secure form`.toLowerCase(),
    taskId: 0,
    preview: "",
    quick: false,
    draft: false,
    at: form.askedAt,
  })),
];

/**
 * The lines of the code a card asks the person to approve: whole, or as the change since they last approved it, each
 * line marked by its first character (`+`, `-`, ` `, `⋯`).
 */
const codeLines = (
  taskId: number,
  code: ApprovalCard["code"],
): Result<"follow">["decisions"][number]["code"] =>
  code === undefined
    ? []
    : code.text.split("\n").map((text, index) => ({
        key: `${taskId}-c${index}`,
        mark: code.diff ? text.slice(0, 1) : "",
        text,
      }));

/**
 * What a message card's filled button does to the draft, in a person's words: "Post comment", "Open pull request".
 * It never reads only "Send", so it is told apart from the composer's send just below it.
 */
const MESSAGE_VERBS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(pr|issue) comment\b/u, "Post comment"],
  [/\bpr review\b/u, "Post review"],
  [/\bpr create\b/u, "Open pull request"],
  [/\bissue create\b/u, "Open issue"],
  [/\brelease create\b/u, "Publish release"],
  [/\bgist create\b/u, "Create gist"],
  [/^send_email$/u, "Send email"],
  [/^post_message$/u, "Post message"],
];
const messageVerb = (action: string): string =>
  MESSAGE_VERBS.find(([pattern]) => pattern.test(action))?.[1] ?? "Post";

/** The card of a parked call: what it would do, its inputs, the message a person may edit, and its answers. */
const approvalDecision = ({ taskId, card }: ParkedCall): Result<"follow">["decisions"][number] => ({
  key: `a-${taskId}`,
  identity: `a-${taskId}`,
  title: card.title,
  taskId,
  heading: approvalHeading(card),
  inputs: card.inputs.map(({ label, value }, index) => ({
    key: `${taskId}-${index}`,
    label,
    value,
  })),
  codeLabel: card.code === undefined ? "" : card.code.diff ? "Changes" : "Code",
  code: codeLines(taskId, card.code),
  bodyLabel: card.body?.label ?? "",
  body: card.body?.text ?? "",
  editable: card.body !== undefined,
  question: card.kind === "question",
  offerAlways: card.offerAlways,
  allowLabel:
    card.kind === "message"
      ? messageVerb(card.action)
      : card.kind === "question"
        ? "Send"
        : card.kind === "extension"
          ? "Load"
          : card.offerAlways
            ? "Allow once"
            : "Allow",
  denyLabel: card.kind === "message" ? "Discard" : card.kind === "question" ? "Skip" : "Deny",
  expiresAt: card.expiresAt ?? 0,
});

/** The calls of the open conversation waiting for the person's OK: its work is stopped until they answer. */
const decisionsOf = (
  activeId: number,
  parked: readonly ParkedCall[],
): Result<"follow">["decisions"] =>
  parked.filter(({ conversationId }) => conversationId === activeId).map(approvalDecision);

/** Needs you uses every parked call. The open chat shows only the cards it can answer. */
export const approvalView = (
  activeId: number,
  activity: ActivityGraph | undefined,
  forms: readonly SecureFormSummary[],
): Pick<Result<"follow">, "needs" | "decisions" | "forms"> => {
  const parked = parkedCalls(activity);
  return {
    needs: needsOf(parked, forms),
    decisions: decisionsOf(activeId, parked),
    forms: forms.map((form) => ({
      id: form.id,
      kind: form.kind,
      conversation: form.conversationId,
      label: form.label,
      reason: form.reason,
      host: form.host,
    })),
  };
};

export const approvalSources = (
  acknowledgements: (scope: string) => Pick<CommandAcknowledgements, "confirm"> | undefined,
): Pick<Sources, "decideApproval" | "readApprovalBodyLimit"> => ({
  readApprovalBodyLimit: () => MAX_APPROVAL_BODY_CHARACTERS,
  /**
   * A person's answer to a call parked at the approvals gate. `edited` says the card's message was changed, and the
   * changed words go with the answer; the card leaves once the session's graph no longer holds the call.
   */
  decideApproval: ([id, taskId, decision, body, edited]) => {
    const session = acknowledgements(id);
    if (session === undefined) return Promise.resolve(disconnected());
    if (!isApprovalAnswer(decision))
      return Promise.resolve({ ok: false, error: "That is not an answer this card offers" });
    return session.confirm({
      type: "approval.decide",
      taskId,
      decision,
      ...(edited && decision !== "deny" ? { body } : {}),
    });
  },
});
