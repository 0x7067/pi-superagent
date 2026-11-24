// What every HTTP source shares: the Worker's origin, a device token's header and a scope's API path.

/** The Worker's origin: app.ts reads it from the build's settings, where only its own top-level consts can, and sets it
 * before any source runs. */
export let origin = "https://backend.invalid";
export const useOrigin = (value: string): void => {
  origin = value;
};

export const authorized = (token: string): Record<string, string> =>
  token === "" ? {} : { authorization: `Bearer ${token}` };

export const titleOf = (title: unknown): string =>
  typeof title === "string" && title !== "" ? title : "Untitled session";

export const redirected = (response: Response): boolean =>
  response.status === 0 || (response.status >= 300 && response.status < 400);

export type ListState = "ok" | "none" | "token" | "signin" | "error";

/**
 * The API of a scope: "" is the repository's workspace and `ws:<uuid>` a workspace a person created, which answers the
 * same calls under its own path.
 */
export const WORKSPACE_SCOPE = "ws:";
export const scopeApi = (scope: string): string =>
  scope.startsWith(WORKSPACE_SCOPE)
    ? `/api/workspaces/${encodeURIComponent(scope.slice(WORKSPACE_SCOPE.length))}`
    : "/api";

export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

export const listOf = (value: unknown): string =>
  Array.isArray(value) ? value.filter((each) => typeof each === "string").join(", ") : "";

export const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

export const recordsOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (each): each is Record<string, unknown> => typeof each === "object" && each !== null,
      )
    : [];

export const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

export const blankless = (value: string): string | undefined =>
  value.trim() === "" ? undefined : value;

export const recordOf = (json: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};
