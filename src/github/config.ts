import { parse } from "yaml";
import type { SandboxKind } from "../sandbox/port.ts";

export const CONFIG_PATH = ".pi/superagent.yml";

export type Rule = {
  /** An issue or PR label this rule matches. */
  readonly label?: string;
  /** What a matching label does: `work` opens work without a mention; `ignore` never acts. */
  readonly action: "work" | "ignore";
  /** A written rule's stable id; a legacy label rule keeps its label as the id. */
  readonly id?: string;
  /** A written rule's instruction, in the team's words. */
  readonly instruction?: string;
  /** `false` leaves the rule out. */
  readonly enabled?: boolean;
};

/** The team-written rules of one repository, from `.pi/superagent.yml` on its base branch. */
export type SuperagentConfig = {
  /** `owner/name`. */
  readonly repo: string;
  /** The agent's GitHub account, such as `@my-agent-bot`. */
  readonly mention: string;
  /** Lowercase GitHub logins allowed to ask for work. */
  readonly allow: readonly string[];
  /** Anyone with write access to the repository may ask for work, besides `allow`. */
  readonly allowWriters: boolean;
  readonly baseBranch: string;
  /** Work items running at once; further ones queue. */
  readonly maxConcurrent: number;
  readonly rules: readonly Rule[];
  /** Record work items without acting on them. */
  readonly record: boolean;
  /** Where work items run: `nimbus` (default), or `linux` for any runtime and test runner. */
  readonly sandbox: SandboxKind;
  /**
   * `off` (default), `ask` to offer written-rule candidates to a person first, or `start` to also start the
   * accepted ones from allowed authors; `record` always observes.
   */
  readonly triage: "off" | "ask" | "start";
  /**
   * `person` (default), or `auto`: a Linux work item merges its own ready pull request under the delivery conditions
   * (proof, green checks, and the merge GitHub allows), using the existing agent account. The size of the change is not
   * one of them: the owner removed it, so a large proven change merges itself as a small one does.
   */
  readonly merge: "person" | "auto";
  /** Slack as a second message source; absent when the file has no `slack` key. */
  readonly slack?: { readonly users: Readonly<Record<string, string>> };
};

export class ConfigError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Maps Slack user ids to lowercase GitHub logins; entries whose login is not text are dropped. */
const slackConfig = (value: unknown): { readonly users: Readonly<Record<string, string>> } => {
  const users = isRecord(value) && isRecord(value.users) ? value.users : {};
  return {
    users: Object.fromEntries(
      Object.entries(users).flatMap(([id, login]) =>
        typeof login === "string" && login.trim() !== "" ? [[id, login.trim().toLowerCase()]] : [],
      ),
    ),
  };
};

/** Validates the parsed file; every later use trusts the result. */
export function normalizeConfig(raw: unknown): SuperagentConfig {
  const config = isRecord(raw) ? raw : {};
  const { repo, mention, allow, rules } = config;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new ConfigError("superagent.yml: `repo` must be owner/name");
  }
  if (typeof mention !== "string" || !/^@[\w-]+$/.test(mention)) {
    throw new ConfigError("superagent.yml: `mention` must be a GitHub login starting with @");
  }
  const allowed = Array.isArray(allow) ? allow.map((login) => String(login).toLowerCase()) : [];
  const allowWriters = config.allowWriters === true || config.allowWriters === "true";
  if (allowed.length === 0 && !allowWriters) {
    throw new ConfigError(
      "superagent.yml: `allow` must list at least one GitHub login, or set `allowWriters: true`",
    );
  }
  const parsedRules = (Array.isArray(rules) ? rules : []).map((rule): Rule => {
    if (
      !isRecord(rule) ||
      !(
        (typeof rule.label === "string" &&
          rule.label.trim() !== "" &&
          (rule.action === "work" || rule.action === "ignore")) ||
        (typeof rule.id === "string" &&
          rule.id.trim() !== "" &&
          typeof rule.instruction === "string" &&
          rule.instruction.trim() !== "")
      ) ||
      (rule.action !== undefined && rule.action !== "work" && rule.action !== "ignore")
    ) {
      throw new ConfigError(
        "superagent.yml: each rule needs id + instruction, or label + action (work|ignore)",
      );
    }
    return {
      ...(typeof rule.label === "string" ? { label: rule.label } : {}),
      action: rule.action === "ignore" ? "ignore" : "work",
      ...(typeof rule.id === "string" ? { id: rule.id } : {}),
      ...(typeof rule.instruction === "string" ? { instruction: rule.instruction.trim() } : {}),
      ...(rule.enabled === undefined
        ? {}
        : { enabled: rule.enabled === true || rule.enabled === "true" }),
    };
  });
  const ids = parsedRules.map((rule) => rule.id ?? rule.label);
  if (new Set(ids).size !== ids.length)
    throw new ConfigError("superagent.yml: rule ids must be unique");
  const sandbox = config.sandbox ?? "nimbus";
  if (sandbox !== "nimbus" && sandbox !== "linux") {
    throw new ConfigError("superagent.yml: `sandbox` must be nimbus or linux");
  }
  const merge = config.merge ?? "person";
  if (merge !== "person" && merge !== "auto") {
    throw new ConfigError("superagent.yml: `merge` must be person or auto");
  }
  if (config.dryRun !== undefined) {
    throw new ConfigError("superagent.yml: `dryRun` is no longer read; say `record` instead");
  }
  if (config.triage === "propose") {
    throw new ConfigError(
      "superagent.yml: `triage: propose` is no longer read; say `triage: ask` instead",
    );
  }
  if (config.triage === "true" || config.triage === true) {
    throw new ConfigError(
      "superagent.yml: `triage: true` is no longer read; say `triage: ask` instead",
    );
  }
  if (config.triage === "false" || config.triage === false) {
    throw new ConfigError(
      "superagent.yml: `triage: false` is no longer read; say `triage: off` instead",
    );
  }
  const triage = config.triage ?? "off";
  if (triage !== "off" && triage !== "ask" && triage !== "start") {
    throw new ConfigError("superagent.yml: `triage` must be off, ask or start");
  }
  const maxConcurrent = Number(config.maxConcurrent ?? 1);
  const record = config.record === true || config.record === "true";
  return {
    repo,
    mention,
    allow: allowed,
    allowWriters,
    baseBranch: typeof config.baseBranch === "string" ? config.baseBranch : "main",
    maxConcurrent: Number.isInteger(maxConcurrent) && maxConcurrent >= 1 ? maxConcurrent : 1,
    rules: parsedRules,
    record,
    sandbox,
    triage,
    merge,
    ...(config.slack === undefined ? {} : { slack: slackConfig(config.slack) }),
  };
}

/** The GitHub login the team mapped to a Slack user id; `undefined` when it is not mapped. */
export function slackLogin(config: SuperagentConfig, slackUser: string): string | undefined {
  const users = config.slack?.users;
  return users !== undefined && Object.hasOwn(users, slackUser) ? users[slackUser] : undefined;
}

export function parseConfig(text: string): SuperagentConfig {
  let raw: unknown;
  try {
    // Every scalar stays text: YAML's own types would read the login `0x7067` as a number and `true` as a boolean.
    raw = parse(text, { schema: "failsafe" });
  } catch (error) {
    throw new ConfigError(
      `superagent.yml: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return normalizeConfig(raw);
}
