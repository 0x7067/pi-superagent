// The workspaces a person can open, the repository's sessions, and the person's name in one.
import { normalizeUsername } from "../shared/identity.ts";
import { ROOT_CONVERSATION_ID } from "../shared/protocol.ts";
import type { Result, Sources } from "../app.contract.d.ts";
import {
  authorized,
  type ListState,
  origin,
  recordOf,
  redirected,
  scopeApi,
  titleOf,
  WORKSPACE_SCOPE,
} from "./http.ts";

/** The workspaces a person created, and the repository's workspace when the deployment serves one. */
const listWorkspaces = async (token: string): Promise<Result<"listWorkspaces">> => {
  const failure = (state: Exclude<ListState, "ok" | "none">): Result<"listWorkspaces"> => ({
    state,
    repository: "",
    workspaces: [],
  });
  let response: Response;
  try {
    response = await fetch(`${origin}/api/workspaces`, {
      headers: authorized(token),
      redirect: "manual",
    });
  } catch {
    return failure("error");
  }
  if (redirected(response)) return failure("signin");
  if (response.status === 401) return failure("token");
  if (!response.ok) return failure("error");
  const body: unknown = await response.json().catch(() => undefined);
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const repository =
    typeof record.repository === "object" && record.repository !== null
      ? (record.repository as Record<string, unknown>)
      : {};
  const listed = Array.isArray(record.workspaces) ? (record.workspaces as unknown[]) : [];
  return {
    state: "ok",
    repository: typeof repository.name === "string" ? repository.name : "",
    workspaces: listed.flatMap((value) =>
      typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
        ? [
            {
              id: value.id,
              title:
                "title" in value && typeof value.title === "string" && value.title !== ""
                  ? value.title
                  : "My workspace",
              // What waits for the person there, as its session last counted: absent while nothing does.
              pending:
                "pending" in value && typeof value.pending === "number" && value.pending > 0
                  ? value.pending
                  : 0,
            },
          ]
        : [],
    ),
  };
};

/** Resolve the default only when opening a workspace. Explicit chat URLs keep their conversation ids. */
const workspacePrimary = async (token: string, id: string): Promise<Result<"workspacePrimary">> => {
  let conversationId: number = ROOT_CONVERSATION_ID;
  try {
    const response = await fetch(`${origin}${scopeApi(`ws:${id}`)}/primary-bot`, {
      headers: authorized(token),
      redirect: "error",
    });
    const choice = response.ok ? recordOf(await response.text()).conversationId : undefined;
    if (typeof choice === "number" && Number.isSafeInteger(choice) && choice > 0)
      conversationId = choice;
  } catch {
    // Opening Main still gives the person a workspace if the preference could not be read.
  }
  return { id, conversationId };
};

const changePrimaryBot = async (
  token: string,
  scope: string,
  conversationId: number,
  request: number,
): Promise<Result<"changePrimaryBot">> => {
  const fallback = "Could not change the primary bot.";
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/primary-bot`, {
      method: "PUT",
      headers: { ...authorized(token), "content-type": "application/json" },
      body: JSON.stringify({ conversationId }),
      redirect: "error",
    });
    if (response.ok) return { request, ok: true, error: "" };
    const stated = recordOf(await response.text().catch(() => "")).error;
    return { request, ok: false, error: typeof stated === "string" ? stated : fallback };
  } catch {
    return { request, ok: false, error: fallback };
  }
};

/** Creates a workspace that serves no repository. The client names it, so a repeated request makes one. */
const createWorkspace = async (token: string): Promise<Result<"createWorkspace">> => {
  const generic = "Could not create a workspace.";
  try {
    const response = await fetch(`${origin}/api/workspaces`, {
      method: "POST",
      headers: { ...authorized(token), "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID() }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    const workspace =
      typeof body === "object" && body !== null && "workspace" in body
        ? (body.workspace as Record<string, unknown> | null)
        : null;
    const id = typeof workspace?.id === "string" ? workspace.id : "";
    if (!response.ok || id === "") {
      const message =
        typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
      return {
        ok: false,
        id: "",
        error: typeof message === "string" && message !== "" ? message : generic,
      };
    }
    return { ok: true, id, error: "" };
  } catch {
    return { ok: false, id: "", error: generic };
  }
};

/**
 * Deletes the workspace a person created that `scope` names, and everything it holds. The Worker answers 200 once
 * nothing of it is left and 202 while it finishes in the background; a workspace already deleted is not found, which
 * is the same outcome for the person.
 */
const deleteWorkspace = async (
  token: string,
  scope: string,
): Promise<Result<"deleteWorkspace">> => {
  const generic = "Could not delete this workspace.";
  if (!scope.startsWith(WORKSPACE_SCOPE)) return { scope, ok: false, error: generic };
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}`, {
      method: "DELETE",
      headers: authorized(token),
      redirect: "error",
    });
    if (response.ok || response.status === 404) return { scope, ok: true, error: "" };
    const body: unknown = await response.json().catch(() => undefined);
    const message =
      typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
    return {
      scope,
      ok: false,
      error: typeof message === "string" && message !== "" ? message : generic,
    };
  } catch {
    return { scope, ok: false, error: generic };
  }
};

const listSessions = async (token: string, scope: string): Promise<Result<"listSessions">> => {
  const failure = (state: Exclude<ListState, "ok">): Result<"listSessions"> => ({
    state,
    sessions: [],
  });
  let response: Response;
  try {
    response = await fetch(`${origin}${scopeApi(scope)}/sessions`, {
      headers: authorized(token),
      redirect: "manual",
    });
  } catch {
    return failure("error");
  }
  if (redirected(response)) return failure("signin");
  if (response.status === 401) return failure("token");
  if (response.status === 404) return failure("none");
  if (!response.ok) return failure("error");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failure("error");
  }
  const listed =
    typeof body === "object" && body !== null && "sessions" in body && Array.isArray(body.sessions)
      ? body.sessions
      : [];
  const sessions = listed.flatMap((value: unknown) =>
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
      ? [
          {
            id: value.id,
            title: titleOf("title" in value ? value.title : undefined),
            repo: "repo" in value && typeof value.repo === "string" ? value.repo : "",
            activeAt:
              "activeAt" in value && typeof value.activeAt === "number" ? value.activeAt : 0,
          },
        ]
      : [],
  );
  return sessions.length === 0 ? failure("none") : { state: "ok", sessions };
};

const loadIdentity = async (
  token: string,
  scope: string,
  stored: string,
): Promise<Result<"loadIdentity">> => {
  if (stored !== "") return { name: "" };
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/identity`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (!response.ok) return { name: "" };
    const body: unknown = await response.json();
    return {
      name:
        typeof body === "object" &&
        body !== null &&
        "username" in body &&
        typeof body.username === "string"
          ? normalizeUsername(body.username)
          : "",
    };
  } catch {
    return { name: "" };
  }
};

export const workspacesSources = {
  listSessions: ([token, scope]) => listSessions(token, scope),
  listWorkspaces: ([token]) => listWorkspaces(token),
  createWorkspace: ([token]) => createWorkspace(token),
  workspacePrimary: ([token, id]) => workspacePrimary(token, id),
  changePrimaryBot: ([token, scope, conversationId, request]) =>
    changePrimaryBot(token, scope, conversationId, request),
  deleteWorkspace: ([token, scope]) => deleteWorkspace(token, scope),
  loadIdentity: ([token, scope, stored]) => loadIdentity(token, scope, stored),
  normalizeName: ([name]) => ({ name: normalizeUsername(name) }),
} satisfies Partial<Sources>;
