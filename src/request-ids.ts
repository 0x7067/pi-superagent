/**
 * The request ids the host makes for submissions nobody typed. Every one is a prefix ending in a colon followed by an
 * identifier, and a person's request id may not contain a colon, so a person can neither take over a host submission
 * nor claim its id in advance.
 */
export const HOST_REQUEST_PREFIX = {
  schedule: "schedule:",
  subagentRun: "subagent-run:",
  subagentReport: "subagent-report:",
  subagentMessage: "subagent-message:",
  subagentFlush: "subagent-flush:",
  subagentFinal: "subagent-final:",
  searchHistory: "search-history:",
  workItem: "work-item:",
  workItemEvidence: "work-item-evidence:",
  workItemReport: "work-item-report:",
  workItemQuestion: "work-item-question:",
  workItemHandback: "work-item-handback:",
  triage: "triage:",
  triageSlack: "triage-slack:",
} as const;
