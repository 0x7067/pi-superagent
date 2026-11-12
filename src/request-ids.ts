/**
 * The request ids the host makes for submissions nobody typed. A person's `prompt.submit` may not use one, so a person
 * can neither take over a host submission nor claim its id in advance.
 */
export const HOST_REQUEST_PREFIX = {
  schedule: "schedule:",
  subagentRun: "subagent-run:",
  subagentReport: "subagent-report:",
  subagentMessage: "subagent-message:",
  searchHistory: "search-history:",
  workItem: "work-item:",
  workItemEvidence: "work-item-evidence:",
  triage: "triage:",
} as const;

/** Whether the host makes ids that begin like this one. */
export const isHostRequestId = (requestId: string): boolean =>
  Object.values(HOST_REQUEST_PREFIX).some((prefix) => requestId.startsWith(prefix));
