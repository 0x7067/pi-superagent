import type { Closed, FailedRun, Feedback, NewIssue } from "../workitems.ts";
import type { Trigger } from "./decide.ts";

/** What a GitHub delivery asks of the agent. */
export type GitHubEvent =
  | { readonly kind: "comment"; readonly repo: string; readonly trigger: Trigger }
  /** The issue or its pull request was closed: its work item is over. */
  | { readonly kind: "closed"; readonly repo: string; readonly closed: Closed }
  /** A new issue, which the agent may assess. */
  | { readonly kind: "opened"; readonly repo: string; readonly issue: NewIssue }
  /** A review, or a comment on a line, of a pull request. */
  | { readonly kind: "feedback"; readonly repo: string; readonly feedback: Feedback }
  /** A workflow failed on a push: when the push was the agent's own merge, the failure is its to fix. */
  | { readonly kind: "run-failed"; readonly repo: string; readonly run: FailedRun }
  | { readonly kind: "ignored"; readonly reason: string };

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Identifies a verified close by its signed payload, independent of mutable delivery headers. */
export async function closeFingerprint(body: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
}

/** Whether two strings are equal; hashing both sides keeps the comparison's time independent of where they differ. */
export async function sameText(expected: string, received: string): Promise<boolean> {
  const left = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(expected)));
  const right = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(received)));
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

/** Checks `X-Hub-Signature-256` against the delivery's raw body. */
export async function verifySignature(
  body: string,
  signature: string | null,
  secret: string,
): Promise<boolean> {
  if (signature === null || secret === "") return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = `sha256=${hex(await crypto.subtle.sign("HMAC", key, encoder.encode(body)))}`;
  return sameText(expected, signature);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const field = (value: unknown, ...path: string[]): unknown => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

/** Reads the fields the agent acts on from a verified delivery; anything else is ignored with a reason. */
export function parseEvent(name: string | null, payload: unknown): GitHubEvent {
  const repo = field(payload, "repository", "full_name");
  const action = field(payload, "action");
  if (typeof repo !== "string") return { kind: "ignored", reason: "no repository" };

  if (name === "issue_comment" && action === "created") {
    const issue = field(payload, "issue", "number");
    const commentId = field(payload, "comment", "id");
    const author = field(payload, "comment", "user", "login");
    const body = field(payload, "comment", "body");
    const title = field(payload, "issue", "title");
    const labels = field(payload, "issue", "labels");
    if (
      typeof issue !== "number" ||
      typeof commentId !== "number" ||
      typeof author !== "string" ||
      typeof title !== "string"
    ) {
      return { kind: "ignored", reason: "malformed issue_comment" };
    }
    return {
      kind: "comment",
      repo,
      trigger: {
        issue,
        commentId,
        author,
        body: typeof body === "string" ? body : "",
        ...(field(payload, "comment", "user", "type") === "Bot" || author.endsWith("[bot]")
          ? { bot: true }
          : {}),
        ...(field(payload, "issue", "pull_request") === undefined ? {} : { pullRequest: true }),
        title,
        labels: (Array.isArray(labels) ? labels : []).flatMap((label) => {
          const labelName = typeof label === "string" ? label : field(label, "name");
          return typeof labelName === "string" ? [labelName] : [];
        }),
      },
    };
  }
  const review = name === "pull_request_review" && action === "submitted";
  if (review || (name === "pull_request_review_comment" && action === "created")) {
    const source = review ? "review" : "comment";
    const pull = field(payload, "pull_request", "number");
    const id = field(payload, source, "id");
    const author = field(payload, source, "user", "login");
    const body = field(payload, source, "body");
    if (typeof pull !== "number" || typeof id !== "number" || typeof author !== "string") {
      return { kind: "ignored", reason: `malformed ${name}` };
    }
    const path = field(payload, "comment", "path");
    const state = field(payload, "review", "state");
    const words = typeof body === "string" ? body.trim() : "";
    // An approval or a review whose words are all in its line comments asks nothing by itself.
    if (words === "" && !(review && state === "approved"))
      return { kind: "ignored", reason: `${name} without words` };
    return {
      kind: "feedback",
      repo,
      feedback: {
        pull,
        id: `${source}-${id}`,
        author,
        body:
          (typeof path === "string" ? `On ${path}: ` : "") +
          (state === "changes_requested" ? "Changes requested. " : "") +
          (words || "Approved."),
        bot: field(payload, source, "user", "type") === "Bot" || author.endsWith("[bot]"),
        // A line comment opens a review thread, where an answer to it belongs.
        ...(review ? {} : { reviewCommentId: id }),
      },
    };
  }
  if (name === "issues" && action === "opened") {
    const number = field(payload, "issue", "number");
    const title = field(payload, "issue", "title");
    const author = field(payload, "issue", "user", "login");
    const body = field(payload, "issue", "body");
    const labels = field(payload, "issue", "labels");
    if (typeof number !== "number" || typeof title !== "string" || typeof author !== "string") {
      return { kind: "ignored", reason: "malformed issues" };
    }
    return {
      kind: "opened",
      repo,
      issue: {
        issue: number,
        title,
        author,
        body: typeof body === "string" ? body : "",
        labels: (Array.isArray(labels) ? labels : []).flatMap((label) => {
          const labelName = typeof label === "string" ? label : field(label, "name");
          return typeof labelName === "string" ? [labelName] : [];
        }),
      },
    };
  }
  if (name === "issues" && action === "closed") {
    const issue = field(payload, "issue", "number");
    if (typeof issue !== "number") return { kind: "ignored", reason: "malformed issues" };
    return { kind: "closed", repo, closed: { issue } };
  }
  if (name === "pull_request" && action === "closed") {
    // A work item's pull request is known by the branch it came from.
    const branch = field(payload, "pull_request", "head", "ref");
    if (typeof branch !== "string") return { kind: "ignored", reason: "malformed pull_request" };
    const headRepo = field(payload, "pull_request", "head", "repo", "full_name");
    if (typeof headRepo === "string" && headRepo.toLowerCase() !== repo.toLowerCase())
      return { kind: "ignored", reason: "pull request from another repository" };
    const sha = field(payload, "pull_request", "merge_commit_sha");
    const by = field(payload, "pull_request", "merged_by", "login");
    const pull = field(payload, "pull_request", "number");
    return {
      kind: "closed",
      repo,
      closed: {
        branch,
        ...(typeof pull === "number" ? { pull } : {}),
        ...(field(payload, "pull_request", "merged") === true
          ? {
              merged: {
                ...(typeof sha === "string" ? { sha } : {}),
                ...(typeof by === "string" ? { by } : {}),
              },
            }
          : {}),
      },
    };
  }
  if (name === "workflow_run" && action === "completed") {
    const id = field(payload, "workflow_run", "id");
    const workflow = field(payload, "workflow_run", "name");
    const branch = field(payload, "workflow_run", "head_branch");
    const sha = field(payload, "workflow_run", "head_sha");
    const url = field(payload, "workflow_run", "html_url");
    if (
      typeof id !== "number" ||
      typeof workflow !== "string" ||
      typeof branch !== "string" ||
      typeof sha !== "string" ||
      typeof url !== "string"
    ) {
      return { kind: "ignored", reason: "malformed workflow_run" };
    }
    // A push, or a workflow chained to one: a deploy that starts when CI completes reports `workflow_run` here.
    const cause = field(payload, "workflow_run", "event");
    if (cause !== "push" && cause !== "workflow_run") {
      return { kind: "ignored", reason: "workflow_run not for a push" };
    }
    if (field(payload, "workflow_run", "conclusion") !== "failure") {
      return { kind: "ignored", reason: "workflow_run did not fail" };
    }
    return { kind: "run-failed", repo, run: { id, workflow, branch, sha, url } };
  }
  return { kind: "ignored", reason: `event ${name ?? "unknown"}.${String(action)}` };
}

/** Name of the session that holds a repository's work items. */
export const REPO_SESSION_PREFIX = "repo:";

/**
 * Session id the chat uses for the served repository's session. That session's real name holds a slash, which a
 * path segment cannot carry.
 */
export const REPO_SESSION_ID = "repo";

export const repoSessionName = (repo: string): string =>
  `${REPO_SESSION_PREFIX}${repo.toLowerCase()}`;
