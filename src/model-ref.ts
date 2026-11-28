import type { ModelRef } from "@earendil-works/pi-durable";

const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash";

/** The model ID can contain slashes. The first slash separates it from the provider. */
export function parseModelRef(name: string): ModelRef | undefined {
  const match = /^([^/]+)\/(.+)$/u.exec(name);
  return match === null ? undefined : { provider: match[1], modelId: match[2] };
}

/** An empty or absent runtime setting selects the default. */
export function modelRef(name?: string): ModelRef {
  const spec = name === undefined || name === "" ? DEFAULT_MODEL : name;
  const model = parseModelRef(spec);
  if (model === undefined) throw new Error(`Model "${spec}" must be <provider>/<model id>`);
  return model;
}
