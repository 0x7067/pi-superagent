/**
 * Where a trigger's calls go: the path every workspace serves, with the selector of a workspace a person created; the
 * repository's workspace needs none.
 */
export function triggerPath(id: string, scope?: { readonly workspace: string }): string {
  return `/api/hooks/${id}${scope === undefined ? "" : `?workspace=${scope.workspace}`}`;
}
