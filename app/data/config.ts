// Settings → Configuration: the workspace's config override and its weekly spend pool.
import type { Result, Sources } from "../app.contract.d.ts";
import type { SpendSummary } from "../shared/protocol.ts";
import type { SettingsSummary } from "../shared/settings.ts";
import { authorized, listOf, objectOf, origin, recordOf, scopeApi } from "./http.ts";
import { textOf } from "../shared/record.ts";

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
  const record = objectOf(body);
  const file = objectOf(record.file);
  const override = objectOf(record.override);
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
    return { scope, ok: false, error: textOf(objectOf(body).error) || "The pool was refused." };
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
const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

/** Projects the settings and spend the session published to the workspace. */
export const settingsView = (
  config: SettingsSummary | undefined,
  spend: SpendSummary | undefined,
): Pick<
  Result<"follow">,
  | "configKeys"
  | "configBy"
  | "configSince"
  | "spendOn"
  | "spendUsed"
  | "spendPool"
  | "spendLeft"
  | "spendResetAt"
> => {
  const used = spend?.usedUsd ?? 0;
  const pool = spend?.poolUsd ?? 0;
  return {
    configKeys: config?.keys.join(", ") ?? "",
    configBy: config?.by ?? "",
    configSince: config?.at ?? 0,
    spendOn: spend?.poolUsd !== undefined,
    spendUsed: dollars(used),
    spendPool: dollars(pool),
    spendLeft: dollars(Math.max(0, pool - used)),
    spendResetAt: spend?.resetAt ?? 0,
  };
};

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
