// A bot's webhook routines, as its details panel lists them.
import type { Result, Sources } from "../app.contract.d.ts";
import { authorized, origin, scopeApi } from "./http.ts";
import { textOf } from "../shared/record.ts";

/** The workspace's webhook routines as a bot's details list them (src/trigger-routes.ts): never a key. */
type HooksView = Result<"readHooks">;

const hooksOf = (body: unknown): HooksView["hooks"] => {
  const listed = (body as { triggers?: unknown } | undefined)?.triggers;
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((each: unknown) => {
    const hook = typeof each === "object" && each !== null ? (each as Record<string, unknown>) : {};
    return typeof hook.id === "string" &&
      typeof hook.conversationId === "number" &&
      typeof hook.instruction === "string" &&
      typeof hook.url === "string"
      ? [
          {
            id: hook.id,
            conversation: hook.conversationId,
            instruction: hook.instruction,
            url: hook.url,
            at: typeof hook.createdAt === "number" ? hook.createdAt : 0,
          },
        ]
      : [];
  });
};

/** The workspace's webhook routines; `id` deletes that one first, and the list answers as it is after. */
const hooksCall = async (token: string, scope: string, id?: string): Promise<HooksView> => {
  const failed = (error: string): HooksView => ({ scope, ok: false, error, hooks: [] });
  try {
    if (id !== undefined) {
      const deleted = await fetch(
        `${origin}${scopeApi(scope)}/triggers/${encodeURIComponent(id)}`,
        { method: "DELETE", headers: authorized(token), redirect: "error" },
      );
      const body: unknown = await deleted.json().catch(() => undefined);
      if (!deleted.ok && deleted.status !== 404)
        return failed(
          textOf((body as { error?: unknown })?.error) || "The routine was not deleted.",
        );
    }
    const response = await fetch(`${origin}${scopeApi(scope)}/triggers`, {
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return failed(textOf((body as { error?: unknown })?.error) || "Could not read the routines.");
    return { scope, ok: true, error: "", hooks: hooksOf(body) };
  } catch {
    return failed("Could not reach the session.");
  }
};

export const hooksSources = {
  readHooks: ([token, scope]) => hooksCall(token, scope),
  deleteHook: ([token, scope, id]) => hooksCall(token, scope, id),
} satisfies Partial<Sources>;
