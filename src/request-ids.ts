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
  /** The first turn in a branch, keyed by its source message and the person's direction. */
  fork: "fork:",
  /** The session's own monitor: a report to a person of a subagent stranded without its parent. */
  monitorReport: "monitor-report:",
  /** The session's supervisor: a check handed back to a worker, and a fact a person must decide on. */
  supervisor: "supervisor:",
  /** An event trigger fired: a webhook call or another source, by the sender's delivery id or the body's hash. */
  trigger: "trigger:",
  /** A message to the workspace's email address: `email:<SHA-256 of its Message-ID>`, so it lands once. */
  email: "email:",
  /** A Slack message to a bot: `slack:<event_id>`, which Slack's retries repeat, so it lands once. */
  slack: "slack:",
  /**
   * A message an embedded page proposed and the person sent: `page:<item>:<the app's request id>`. It is the page's,
   * never the person's word (src/pages.ts, `admitPageMessage`).
   */
  page: "page:",
} as const;
