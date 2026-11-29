import type { Result, Sources } from "../app.contract.d.ts";
import {
  disconnected,
  type SocketReceipt,
  type UnsentCommand,
} from "../shared/client/command-acknowledgements.ts";
import {
  type ApprovalRuleSummary,
  type ApprovalRulesChange,
  type ApprovalRulesSummary,
  MAX_APPROVAL_RULE_CHARACTERS,
  MAX_APPROVAL_RULES,
} from "../shared/approval-rules.ts";

type RulesView = Omit<Result<"readRules">, "scope">;
type RulesCommand = Extract<UnsentCommand, { type: "approval.rules" }>;
type RuleEdit = {
  readonly action: string;
  readonly effect: string;
  readonly when: string;
  readonly tool: string;
  readonly operation: string;
  readonly target: string;
  readonly contains: string;
  readonly id: string;
  readonly on: boolean;
};

const rulesRefused = (error: string, confirm = false): RulesView => ({
  ok: false,
  error,
  confirm,
  autoReview: true,
  asks: [],
  allows: [],
});

/** What narrows a rule beyond its tool, in one line: "gh pr comment · #12 · contains “deploy”". */
const ruleDetail = (rule: ApprovalRuleSummary): string =>
  [
    rule.tool,
    rule.operation ?? "",
    rule.target ?? "",
    rule.contains === undefined ? "" : `contains “${rule.contains}”`,
  ]
    .filter((part) => part !== "")
    .join(" · ");

const rulesViewOf = (rules: ApprovalRulesSummary): RulesView => {
  const row = (rule: ApprovalRuleSummary) => ({
    id: rule.id,
    when: rule.when,
    detail: ruleDetail(rule),
  });
  return {
    ok: true,
    error: "",
    confirm: false,
    autoReview: rules.autoReview,
    asks: rules.rules.filter(({ effect }) => effect === "ask").map(row),
    allows: rules.rules.filter(({ effect }) => effect === "allow").map(row),
  };
};

/** A change as the sheet names it: its action, and the fields that action takes. */
const rulesChange = ({
  action,
  effect,
  when,
  tool,
  operation,
  target,
  contains,
  id,
  on,
}: RuleEdit): ApprovalRulesChange | string => {
  switch (action) {
    case "add":
      if (when.trim() === "" || tool.trim() === "")
        return "Say when the rule applies, and its tool.";
      return {
        action: "add",
        effect: effect === "allow" ? "allow" : "ask",
        when: when.trim(),
        tool: tool.trim(),
        ...(operation.trim() === "" ? {} : { operation: operation.trim() }),
        ...(target.trim() === "" ? {} : { target: target.trim() }),
        ...(contains === "" ? {} : { contains }),
      };
    case "remove":
      return { action: "remove", id };
    case "auto_review":
      return { action: "auto_review", on };
    default:
      return `Nothing to change as ${action}.`;
  }
};

/** Reads the workspace rules, or returns the new snapshot or confirmation request after an edit. */
export const approvalRulesSources = (
  session: (scope: string) =>
    | {
        readonly request: (command: RulesCommand) => Promise<SocketReceipt>;
        readonly error: () => string | undefined;
      }
    | undefined,
): Pick<Sources, "readApprovalRuleLimits" | "readRules" | "changeRules"> => {
  const ask = async (scope: string, command: RulesCommand): Promise<Result<"readRules">> => {
    const workspace = session(scope);
    if (workspace === undefined) return { scope, ...rulesRefused(disconnected().error) };
    const receipt = await workspace.request(command);
    if (!receipt.ok) {
      if ("reason" in receipt && receipt.reason === "not-sent")
        return { scope, ...rulesRefused(workspace.error() ?? receipt.error.message) };
      return { scope, ...rulesRefused(receipt.error.message, receipt.error.code === "confirm") };
    }
    const view =
      receipt.command === "approval.rules"
        ? rulesViewOf(receipt.rules)
        : rulesRefused("The session returned an unexpected approval rules reply.");
    return { scope, ...view };
  };

  return {
    readApprovalRuleLimits: () => ({
      count: MAX_APPROVAL_RULES,
      characters: MAX_APPROVAL_RULE_CHARACTERS,
    }),
    readRules: ([scope]) => ask(scope, { type: "approval.rules" }),
    changeRules: async ([
      scope,
      action,
      effect,
      when,
      tool,
      operation,
      target,
      contains,
      id,
      on,
      confirmed,
    ]) => {
      const change = rulesChange({
        action,
        effect,
        when,
        tool,
        operation,
        target,
        contains,
        id,
        on,
      });
      if (typeof change === "string") return { scope, ...rulesRefused(change) };
      return ask(scope, {
        type: "approval.rules",
        change,
        ...(confirmed ? { confirmed: true } : {}),
      });
    },
  };
};
