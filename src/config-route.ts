import type { JsonReply as Reply } from "./http-response.ts";
import type { SettingsSaveResult, SettingsView } from "./settings.ts";

type ConfigSession = {
  configView(): Promise<SettingsView>;
  clearConfigOverride(by: string): Promise<{ readonly ok: true }>;
  setConfigOverride(input: {
    readonly text: string;
    readonly by: string;
  }): Promise<SettingsSaveResult>;
};

/** Read, set or clear a workspace's settings document. */
export async function configRoute(
  request: Request,
  session: ConfigSession,
  by: string,
  repository: boolean,
  reply: Reply,
): Promise<Response> {
  if (request.method === "GET") return reply(await session.configView(), 200);
  if (request.method === "DELETE") return reply(await session.clearConfigOverride(by), 200);
  if (request.method !== "PUT")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    if (repository) return reply({ error: "invalid JSON" }, 400);
  }
  if (
    typeof input !== "object" ||
    input === null ||
    !("text" in input) ||
    typeof input.text !== "string"
  )
    return reply(
      {
        error: repository
          ? "the override needs a text document"
          : "the settings need a text document",
      },
      400,
    );
  const result = await session.setConfigOverride({ text: input.text, by });
  return reply(result, result.ok ? 200 : 400);
}
