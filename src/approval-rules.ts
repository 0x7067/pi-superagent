/** Grok Bot's limits on Auto Review rules: 20 of each kind, each up to 1,000 characters of the person's words. */
export const MAX_APPROVAL_RULES = 20;
export const MAX_APPROVAL_RULE_CHARACTERS = 1_000;

/**
 * One Auto Review rule as a person reads and edits it: Ask first or Allow automatically, the person's words, and the
 * call it matches (a tool, and optionally an operation such as `gh pr comment`, a target such as `#12`, and text the
 * call's arguments contain).
 */
export interface ApprovalRuleSummary {
  readonly id: string;
  readonly effect: "ask" | "allow";
  readonly when: string;
  readonly tool: string;
  readonly operation?: string;
  readonly target?: string;
  readonly contains?: string;
}

/** The workspace's Auto Review: whether it is on, and its rules. */
export interface ApprovalRulesSummary {
  readonly autoReview: boolean;
  readonly rules: readonly ApprovalRuleSummary[];
}

/** A change a person makes to the rules, the same three the chat's `approval_rules` tool makes. */
export type ApprovalRulesChange =
  | ({ readonly action: "add" } & Omit<ApprovalRuleSummary, "id">)
  | { readonly action: "remove"; readonly id: string }
  | { readonly action: "auto_review"; readonly on: boolean };

/** A read or confirmed edit of workspace rules from the app. */
export interface ApprovalRulesRequest {
  readonly change?: ApprovalRulesChange;
  readonly confirmed?: true;
}

type ApprovalRulesRefusal = {
  readonly ok: false;
  readonly error: { readonly code: "confirm" | "refused"; readonly message: string };
};

type ApprovalRulesReply =
  | ApprovalRulesRefusal
  | { readonly ok: true; readonly rules: ApprovalRulesSummary };

export type RuleEffect = ApprovalRuleSummary["effect"];

/**
 * One rule: the person's words, and the call it matches. `tool` names the tool; `action` and `target` narrow it to an
 * operation the card named (`gh pr comment` on `#12`); `contains` matches text in the call's arguments.
 */
export type ApprovalRule = Omit<ApprovalRuleSummary, "operation"> & {
  readonly action?: string;
  readonly at: number;
  readonly by?: string;
};

export type ApprovalRulesState = {
  /** Auto Review is on unless a person turned it off. */
  autoReview?: false;
  rules: ApprovalRule[];
  next: number;
};

export const emptyApprovalRules = (): ApprovalRulesState => ({ rules: [], next: 1 });

/** The changes that need confirmation in the app or an approval card when called by a bot. */
export function approvalRuleConfirmation(
  change:
    | { readonly action?: unknown; readonly effect?: unknown; readonly on?: unknown }
    | undefined,
): "auto_review" | "add" | "remove" | undefined {
  if (change?.action === "auto_review" && change.on === false) return "auto_review";
  if (change?.action === "add" && change.effect === "allow") return "add";
  if (change?.action === "remove") return "remove";
  return undefined;
}

/**
 * Adds a rule. An Ask first rule past the limit is refused; an Allow rule past it replaces the oldest Allow rule, as
 * Grok Bot's Always allow does. The same rule twice is kept once.
 */
export function addRule(
  state: ApprovalRulesState,
  rule: Omit<ApprovalRule, "id">,
): { readonly added: ApprovalRule } | { readonly error: string } {
  if (rule.when.length > MAX_APPROVAL_RULE_CHARACTERS)
    return { error: `A rule is at most ${MAX_APPROVAL_RULE_CHARACTERS} characters.` };
  const same = state.rules.find(
    (each) =>
      each.effect === rule.effect &&
      each.tool === rule.tool &&
      each.action === rule.action &&
      each.target === rule.target &&
      each.contains === rule.contains,
  );
  if (same !== undefined) return { added: same };
  const ofKind = state.rules.filter((each) => each.effect === rule.effect);
  if (ofKind.length >= MAX_APPROVAL_RULES) {
    if (rule.effect === "ask")
      return {
        error: `There are already ${MAX_APPROVAL_RULES} Ask first rules; remove one first.`,
      };
    state.rules = state.rules.filter((each) => each !== ofKind[0]);
  }
  const added: ApprovalRule = { ...rule, id: String(state.next) };
  state.next += 1;
  state.rules.push(added);
  return { added };
}

/**
 * Makes one change to the rules, as the chat tool and the app both make it: the refusal in the person's words, or
 * undefined once it is made. A guard on loosening is the caller's (the gate for the tool, a confirmation for the app).
 */
export function changeRules(
  state: ApprovalRulesState,
  change: ApprovalRulesChange,
  now: number,
  by?: string,
): string | undefined {
  switch (change.action) {
    case "auto_review":
      if (change.on) delete state.autoReview;
      else state.autoReview = false;
      return undefined;
    case "remove": {
      const before = state.rules.length;
      state.rules = state.rules.filter((rule) => rule.id !== change.id);
      return state.rules.length === before ? `No rule ${change.id}.` : undefined;
    }
    case "add": {
      const added = addRule(state, {
        effect: change.effect,
        when: change.when,
        tool: change.tool,
        ...(change.operation === undefined ? {} : { action: change.operation }),
        ...(change.target === undefined ? {} : { target: change.target }),
        ...(change.contains === undefined ? {} : { contains: change.contains }),
        at: now,
        ...(by === undefined ? {} : { by }),
      });
      return "error" in added ? added.error : undefined;
    }
  }
}

/** The rules as a person reads them in the app: Auto Review's state and each rule, in the order kept. */
const rulesSummary = (state: ApprovalRulesState): ApprovalRulesSummary => ({
  autoReview: state.autoReview !== false,
  rules: state.rules.map((rule) => ({
    id: rule.id,
    effect: rule.effect,
    when: rule.when,
    tool: rule.tool,
    ...(rule.action === undefined ? {} : { operation: rule.action }),
    ...(rule.target === undefined ? {} : { target: rule.target }),
    ...(rule.contains === undefined ? {} : { contains: rule.contains }),
  })),
});

/** Refuse a request that needs confirmation before either host opens its workspace state. */
export function prepareApprovalRulesRequest({
  change,
  confirmed,
}: ApprovalRulesRequest):
  | ApprovalRulesRefusal
  | ((state: ApprovalRulesState, now: number, by?: string) => ApprovalRulesReply) {
  if (approvalRuleConfirmation(change) !== undefined && confirmed !== true) {
    return {
      ok: false,
      error: { code: "confirm", message: "This lets more run without asking: confirm it first." },
    };
  }
  return (state, now, by) => {
    const refused = change === undefined ? undefined : changeRules(state, change, now, by);
    return refused === undefined
      ? { ok: true, rules: rulesSummary(state) }
      : { ok: false, error: { code: "refused", message: refused } };
  };
}
