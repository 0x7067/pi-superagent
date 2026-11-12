/** Why a request was accepted. Written once when its Job is created and never changed. */
export type Grant = {
  /** Where the request arrived. */
  readonly source: "github" | "slack" | "chat";
  /** Who asked: a GitHub login for github, a verified identity for chat. */
  readonly by: string;
  /** explicit: a person addressed the agent. inferred: triage proposed it and a person approved. */
  readonly strength: "explicit" | "inferred";
  /** What let this person in: the allow list, repository write access, being a bot whose review is admitted, or web-chat access. */
  readonly allowedBy: "allow" | "writer" | "bot" | "access";
  /** The label of the work rule that started this without a mention, when one did. */
  readonly label?: string;
};
