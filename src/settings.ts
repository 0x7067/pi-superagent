import { parse } from "yaml";

/**
 * A workspace's own settings (ADR 0001: "Settings in `.pi/superagent.yml` that are not about a repository (the spend
 * ceiling, the mute) move to the workspace"). They are kept in the workspace's storage, written by a person through the
 * authenticated API, and read by the spend watch. A workspace without them has no ceiling and is not muted.
 */
export type WorkspaceSettings = {
  /** The mute: when true, the workspace records what it would do and acts on nothing. */
  readonly record: boolean;
  /** The most the workspace may spend on models in one UTC day, in US dollars; absent, no ceiling. */
  readonly maxDailySpend?: number;
};

/** The settings as a person wrote them, who wrote them and when: what the workspace keeps. */
export type SettingsDocument = {
  /** A YAML mapping of some of `SETTINGS_KEYS`. */
  readonly text: string;
  readonly by: string;
  /** Unix milliseconds. */
  readonly at: number;
};

/** Every key a workspace's settings document may hold. */
export const SETTINGS_KEYS = ["maxDailySpend", "record"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The mapping a settings text holds; every scalar stays text, so `0x7067` is not read as a number. */
function mapping(text: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = parse(text, { schema: "failsafe" });
  } catch (error) {
    throw new Error(`settings: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) throw new Error("settings: a mapping of settings is expected");
  return raw;
}

/** The two values, validated: what every reader trusts. */
function values(raw: Record<string, unknown>): WorkspaceSettings {
  const record = raw.record === true || raw.record === "true";
  if (raw.record !== undefined && !record && raw.record !== false && raw.record !== "false")
    throw new Error("settings: `record` must be true or false");
  const maxDailySpend = raw.maxDailySpend === undefined ? undefined : Number(raw.maxDailySpend);
  if (maxDailySpend !== undefined && (!Number.isFinite(maxDailySpend) || maxDailySpend < 0))
    throw new Error("settings: `maxDailySpend` must be a number of US dollars per day, or absent");
  return { record, ...(maxDailySpend === undefined ? {} : { maxDailySpend }) };
}

/**
 * A settings document as a person writes it: a mapping of at least one of `SETTINGS_KEYS`, refusing any other key, so
 * a typo is said rather than silently ignored.
 */
export function parseSettings(
  text: string,
):
  | { readonly ok: true; readonly settings: WorkspaceSettings; readonly keys: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  try {
    const raw = mapping(text);
    const keys = Object.keys(raw).sort();
    if (keys.length === 0) throw new Error("settings: name at least one setting");
    const unknown = keys.filter((key) => !(SETTINGS_KEYS as readonly string[]).includes(key));
    if (unknown.length > 0)
      throw new Error(
        `settings: ${unknown.map((key) => `\`${key}\``).join(", ")} is not a setting; the settings are ${SETTINGS_KEYS.join(", ")}`,
      );
    return { ok: true, settings: values(raw), keys };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The settings a stored document gives, as the spend watch reads them. A document an earlier version stored as a
 * repository's config override may hold the file's other keys too: those were about work items, and are not read.
 * One that cannot be read gives the defaults, and says why.
 */
export function readSettings(text: string | undefined): {
  readonly settings: WorkspaceSettings;
  readonly problem?: string;
} {
  if (text === undefined) return { settings: { record: false } };
  try {
    return { settings: values(mapping(text)) };
  } catch (error) {
    return {
      settings: { record: false },
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The settings in force, as published in a session snapshot. */
export type SettingsSummary = Pick<SettingsDocument, "by" | "at"> & {
  /** Only the workspace settings, even when an earlier version stored other keys alongside them. */
  readonly keys: readonly string[];
};

export function settingsSummary({ text, by, at }: SettingsDocument): SettingsSummary {
  let keys: readonly string[] = [];
  try {
    keys = Object.keys(mapping(text))
      .filter((key) => (SETTINGS_KEYS as readonly string[]).includes(key))
      .sort();
  } catch {
    // An unreadable stored document retains its authorship, with no known keys.
  }
  return { keys, by, at };
}

/** The saved text, its summary, and the keys the settings editor may edit. */
export type SettingsView = {
  readonly file: { readonly keys: readonly string[] };
  readonly override?: SettingsDocument & SettingsSummary;
};

export type SettingsSaveResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | { readonly ok: false; readonly error: string };

export function settingsView(document?: SettingsDocument): SettingsView {
  return {
    file: { keys: SETTINGS_KEYS },
    ...(document === undefined
      ? {}
      : { override: { text: document.text, ...settingsSummary(document) } }),
  };
}

/** A workspace's weekly spend pool is a finite number of US dollars from 0 to 100,000. */
export function weeklyPoolProblem(usd: number): string | undefined {
  const max = 100_000;
  return Number.isFinite(usd) && usd >= 0 && usd <= max
    ? undefined
    : `the weekly pool must be a number of US dollars from 0 to ${max}`;
}
