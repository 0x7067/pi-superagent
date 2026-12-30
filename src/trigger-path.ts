export const TRIGGER_ID = /^(\d{1,9})-([0-9a-f]{32})$/u;

/**
 * Where a trigger's calls go: the path every workspace serves, with the selector of a workspace a person created; the
 * repository's workspace needs none.
 */
export function triggerPath(id: string, scope?: { readonly workspace: string }): string {
  if (typeof id !== "string" || (id !== SLACK_EVENTS_HOOK && !TRIGGER_ID.test(id)))
    throw new TypeError("Invalid trigger id");
  // UUIDs in production, shorter slugs in the app fixture. Neither can introduce query syntax.
  if (
    scope !== undefined &&
    (typeof scope.workspace !== "string" || !/^[a-z0-9-]{1,36}$/u.test(scope.workspace))
  )
    throw new TypeError("Invalid workspace selector");
  return `/api/hooks/${id}${scope === undefined ? "" : `?workspace=${scope.workspace}`}`;
}

/** The path segment of the events URL under `/api/hooks/`. A trigger's id is `<n>-<hex>`, so it never collides. */
export const SLACK_EVENTS_HOOK = "slack";
