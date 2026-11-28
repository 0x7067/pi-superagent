// Settings → Configuration: the workspace's config override and its weekly spend pool.
import type { Result, Sources } from "../app.contract.d.ts";
import { authorized, listOf, origin, recordOf, scopeApi, textOf } from "./http.ts";

type ConfigView = Result<"readConfig">;
type WorkspaceReply = Result<"saveConfig">;

const emptyConfig = (scope: string, error: string): ConfigView => ({
  scope,
  ok: false,
  error,
  fileKeys: "",
  fileProblem: "",
  override: "",
  by: "",
});

const configOf = (scope: string, body: unknown): ConfigView => {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const file =
    typeof record.file === "object" && record.file !== null
      ? (record.file as Record<string, unknown>)
      : {};
  const override =
    typeof record.override === "object" && record.override !== null
      ? (record.override as Record<string, unknown>)
      : {};
  return {
    scope,
    ok: record.ok !== false && record.error === undefined,
    error: textOf(record.error),
    fileKeys: listOf(file.keys),
    fileProblem: textOf(file.problem),
    override: textOf(override.text),
    by: textOf(override.by),
  };
};

/** The override in force, and the file's keys it may name. */
const readConfig = async (token: string, scope: string): Promise<ConfigView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/config`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (!response.ok) return emptyConfig(scope, "Could not read the session's config.");
    return configOf(scope, await response.json());
  } catch {
    return emptyConfig(scope, "Could not read the session's config.");
  }
};

/** Writes the override, or clears it: the Worker refuses one a decision could not read. */
const writeConfig = async (
  token: string,
  scope: string,
  method: "PUT" | "DELETE",
  text: string,
): Promise<WorkspaceReply> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/config`, {
      method,
      headers: {
        ...authorized(token),
        ...(method === "PUT" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "PUT" ? { body: JSON.stringify({ text }) } : {}),
      redirect: "error",
    });
    if (response.ok) return { scope, ok: true, error: "" };
    const stated = recordOf(await response.text().catch(() => "")).error;
    return { scope, ok: false, error: textOf(stated) || "The override was refused." };
  } catch {
    return { scope, ok: false, error: "Could not reach the session." };
  }
};

/** Sets the workspace's weekly pool, or clears it with `undefined`: the Worker refuses one out of its range. */
const writeSpend = async (
  token: string,
  scope: string,
  usd: number | undefined,
): Promise<WorkspaceReply> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/spend`, {
      method: usd === undefined ? "DELETE" : "PUT",
      headers: {
        ...authorized(token),
        ...(usd === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(usd === undefined ? {} : { body: JSON.stringify({ usd }) }),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok) return { scope, ok: true, error: "" };
    const stated =
      typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
    return {
      scope,
      ok: false,
      error: typeof stated === "string" && stated !== "" ? stated : "The pool was refused.",
    };
  } catch {
    return { scope, ok: false, error: "Could not reach the session." };
  }
};

/** Dollars as a person types them, with or without the sign: `50`, `$12.50`; `undefined` for anything else. */
const dollarsOf = (text: string): number | undefined => {
  const trimmed = text.trim().replace(/^\$\s*/u, "");
  const usd = trimmed === "" ? Number.NaN : Number(trimmed);
  return Number.isFinite(usd) ? usd : undefined;
};

/** An amount of US dollars as a person reads it: `$12.40`. */
export const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

export const configSources = {
  readConfig: ([token, scope]) => readConfig(token, scope),
  saveConfig: ([token, scope, text]) => writeConfig(token, scope, "PUT", text),
  clearConfig: ([token, scope]) => writeConfig(token, scope, "DELETE", ""),
  saveSpend: ([token, scope, text]) => {
    const usd = dollarsOf(text);
    return usd === undefined
      ? { scope, ok: false, error: "Enter the pool in US dollars, such as 50." }
      : writeSpend(token, scope, usd);
  },
  clearSpend: ([token, scope]) => writeSpend(token, scope, undefined),
} satisfies Partial<Sources>;
