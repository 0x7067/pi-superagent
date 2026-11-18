type Policy = {
  readonly allow: readonly string[];
  readonly allowWriters: boolean;
  readonly rules: readonly {
    readonly label?: string;
    readonly action: "work" | "ignore";
    readonly enabled?: boolean;
  }[];
};

type Decision =
  | {
      readonly act: true;
      readonly reason: string;
      readonly allowedBy: "allow" | "writer";
      readonly label?: string;
    }
  | {
      readonly act: false;
      readonly why: "own comment" | "ignored by rule" | "not allowed" | "no mention";
      readonly reason: string;
    };

export function decideRequest(
  input: {
    readonly author: string;
    readonly botLogin: string;
    readonly labels: readonly string[];
    readonly addressed: boolean;
    readonly writer?: boolean;
  },
  policy: Policy,
): Decision {
  const author = input.author.toLowerCase();
  if (author === input.botLogin.toLowerCase()) {
    return { act: false, why: "own comment", reason: "own comment" };
  }
  const ruleLabel = (action: "work" | "ignore") =>
    policy.rules.find(
      (rule) =>
        rule.enabled !== false &&
        rule.action === action &&
        rule.label !== undefined &&
        input.labels.includes(rule.label),
    )?.label;
  if (ruleLabel("ignore") !== undefined) {
    return { act: false, why: "ignored by rule", reason: "ignored by rule" };
  }
  const allowedBy = policy.allow.includes(author)
    ? "allow"
    : policy.allowWriters && input.writer === true
      ? "writer"
      : undefined;
  if (allowedBy === undefined) {
    return { act: false, why: "not allowed", reason: `author ${input.author} not in allow list` };
  }
  if (input.addressed) return { act: true, reason: "mentioned by allowed user", allowedBy };
  const label = ruleLabel("work");
  if (label !== undefined) return { act: true, reason: `rule: label ${label}`, allowedBy, label };
  return { act: false, why: "no mention", reason: "no mention" };
}
