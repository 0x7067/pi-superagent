import { newTemplateCode, parseTemplate, type TemplateStore } from "./templates.ts";

const TEMPLATE_DIRECTORY_NAME = "templates";

/**
 * The deployment's bot templates: one object of this class, apart from every index, so no workspace owns them. A store
 * given the `source` session records it on every template it stores, so deleting that workspace deletes them.
 */
export const templateStore = (env: Pick<Env, "SESSION_INDEX">, source?: string): TemplateStore => {
  const stub = env.SESSION_INDEX.getByName(TEMPLATE_DIRECTORY_NAME);
  return {
    put: async (template, code) => {
      const kept = code ?? newTemplateCode();
      await stub.putTemplate(kept, JSON.stringify(template), Date.now(), source);
      return kept;
    },
    get: async (code) => {
      const body = await stub.template(code);
      if (body === undefined) return undefined;
      try {
        return parseTemplate(JSON.parse(body));
      } catch {
        // A stored body that is no JSON is no template: it reads as absent, as a deleted one does.
        return undefined;
      }
    },
    delete: async (code) => {
      await stub.deleteTemplate(code);
    },
  };
};

/** Deletes every template the session `source` published, as deleting its workspace does. */
export const deleteTemplatesFrom = (
  env: Pick<Env, "SESSION_INDEX">,
  source: string,
): Promise<void> =>
  env.SESSION_INDEX.getByName(TEMPLATE_DIRECTORY_NAME).deleteTemplatesFrom(source);
