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
  /** The session's own monitor: a nudge to a worker that has shown nothing new, and a report to a person. */
  monitorNudge: "monitor-nudge:",
  monitorReport: "monitor-report:",
  /** The session's supervisor: a check handed back to a worker, and a fact a person must decide on. */
  supervisor: "supervisor:",
  triage: "triage:",
  triageSlack: "triage-slack:",
  /** An event trigger fired: a webhook call or another source, by the sender's delivery id or the body's hash. */
  trigger: "trigger:",
  /** A message to the workspace's email address: `email:<SHA-256 of its Message-ID>`, so it lands once. */
  email: "email:",
  /** A Slack message to a bot: `slack:<event_id>`, which Slack's retries repeat, so it lands once. */
  slack: "slack:",
} as const;
