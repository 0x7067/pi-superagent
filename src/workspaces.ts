import { personEmail } from "./identity.ts";

/**
 * A workspace is a `Session` Durable Object (ADR 0001): it holds a person's bots, their conversations, routines,
 * memory and one computer. Its Durable Object name says which kind it is, and a name is never migrated:
 *
 * - `repo:<owner/name>`: the workspace of the repository this deployment serves (`GITHUB_REPO`), through the GitHub
 *   connector. Production's data lives here.
 * - `workspace:<uuid>`: a workspace a person created, which serves no repository.
 * - `instance:<uuid>`: a retired shared instance's workspace. It opens only to be erased
 *   (`SessionIndex.retireInstances`), and opens nothing once it is.
 *
 * A workspace created by a person and a retired instance use the same name for their own SessionIndex object.
 * Construct and recognize these persisted names here.
 */

/** Prefix of the session that serves a repository through the GitHub connector. */
export const REPO_SESSION_PREFIX = "repo:";

/**
 * The id the session list keeps a scope's one session under. A repository's session name holds a slash, which a path
 * segment cannot carry; the value stays `"repo"` because rows and socket paths stored before workspaces carry it.
 */
export const REPO_SESSION_ID = "repo";

export const repoSessionName = (repo: string): string =>
  `${REPO_SESSION_PREFIX}${repo.toLowerCase()}`;

/** Prefix of a workspace a person created. */
const WORKSPACE_PREFIX = "workspace:";

export type WorkspaceId = string & { readonly __brand: "WorkspaceId" };

/** A workspace id is a lowercase UUID. */
export function isWorkspaceId(value: unknown): value is WorkspaceId {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}

export const workspaceSessionName = (id: WorkspaceId): string => `${WORKSPACE_PREFIX}${id}`;

/** The workspace id a session name carries, when it is a workspace a person created. */
export function workspaceFromSessionName(name?: string): WorkspaceId | undefined {
  const id = name?.startsWith(WORKSPACE_PREFIX) ? name.slice(WORKSPACE_PREFIX.length) : undefined;
  return isWorkspaceId(id) ? id : undefined;
}

/** The shared computer and browser use the same name derived from the workspace's Durable Object ID. */
export const computerId = (sessionKey: string): string => `${sessionKey}-computer`;

/** Where a workspace's take-over page lives, under the path that admits its people. */
export const BROWSER_PATH = "computer/";

/** A public route's workspace address, before the directory checks that the workspace exists. */
export type WorkspaceSelector =
  | { readonly kind: "repo" }
  | { readonly kind: "workspace"; readonly id: string };

/** Prefix of a retired shared instance's workspace. */
const RETIRED_INSTANCE_PREFIX = "instance:";

export const retiredInstanceSessionName = (id: string): string => `${RETIRED_INSTANCE_PREFIX}${id}`;

/** The id a retired shared instance's session name carries. */
export function retiredInstanceFromSessionName(name?: string): string | undefined {
  const id = name?.startsWith(RETIRED_INSTANCE_PREFIX)
    ? name.slice(RETIRED_INSTANCE_PREFIX.length)
    : undefined;
  return isWorkspaceId(id) ? id : undefined;
}

/** Who a workspace belongs to: the signed-in person's email, or the credential that called when it names nobody. */
export type WorkspaceOwner = string & { readonly __brand: "WorkspaceOwner" };

export function workspaceOwner(authorization: {
  readonly via: string;
  readonly email?: string;
}): WorkspaceOwner {
  const email = personEmail(authorization.email ?? "");
  return (email === "" ? `${authorization.via}:` : email) as WorkspaceOwner;
}

/** One workspace as its person's list shows it. */
export type WorkspaceSummary = {
  readonly id: WorkspaceId;
  /**
   * The name the person gave it, else the one its main bot gave it after its first request, else its placeholder
   * (`placeholderName`).
   */
  readonly title?: string;
  readonly createdAt: number;
  /**
   * How many things in it wait for the person, as its Needs you counts them: questions, approvals and Secure Forms.
   * Absent while nothing waits.
   */
  readonly pending?: number;
};

/**
 * The name of a workspace nobody has named yet, from which of its person's workspaces it is: the first is "My
 * workspace", later ones "Workspace 2", "Workspace 3". Its number is given once, when it is made, so the name never
 * shifts when another is named or deleted, and never reads like a command.
 */
export const placeholderName = (ordinal: number): string =>
  ordinal <= 1 ? "My workspace" : `Workspace ${ordinal}`;

/** The most characters a workspace's name keeps. */
export const MAX_WORKSPACE_NAME = 80;

/** A name as a person typed it, trimmed to one line; empty when they gave none. */
export const workspaceName = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, MAX_WORKSPACE_NAME) : "";

/** A workspace link opens whichever bot currently holds its primary role. */
export const workspaceUrl = (id: WorkspaceId): string => `/ws/${id}?open=primary`;
