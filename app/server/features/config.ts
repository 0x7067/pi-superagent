// The workspace's settings document and weekly pool of model spend. The s-config scenario opens with both in force.
import { configRoute } from "../../../src/config-route.ts";
import {
  parseSettings,
  type SettingsDocument,
  type SettingsSaveResult,
  settingsSummary,
  settingsView,
  weeklyPoolProblem,
} from "../../../src/settings.ts";
import { spendRoute } from "../../../src/spend-route.ts";
import { json, mode, send, sessionOf, workspaceSockets, type Feature } from "../core.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

const configReply = workspaceReplyFor("config");
const spendReply = workspaceReplyFor("spend");

function workspaceSettings(scope: string, configOverride?: SettingsDocument, spendPool?: number) {
  const spendUsage = () => ({
    usedUsd: 12.4,
    ...(spendPool === undefined ? {} : { poolUsd: spendPool }),
    resetAt: 1_700_438_400_000,
  });

  function publishConfig(): void {
    for (const socket of workspaceSockets(scope, mode.scenario))
      send(socket, { type: "session.snapshot", session: sessionOf(socket) });
  }

  return {
    snapshot: () => ({
      ...(configOverride === undefined ? {} : { config: settingsSummary(configOverride) }),
      ...(spendPool === undefined ? {} : { spend: spendUsage() }),
    }),
    async configView() {
      return settingsView(configOverride);
    },
    async clearConfigOverride() {
      configOverride = undefined;
      publishConfig();
      return { ok: true as const };
    },
    async setConfigOverride({
      text,
      by,
    }: {
      readonly text: string;
      readonly by: string;
    }): Promise<SettingsSaveResult> {
      const parsed = parseSettings(text);
      if (!parsed.ok) return parsed;
      configOverride = { text, by, at: 1_700_000_100_000 };
      publishConfig();
      return { ok: true, keys: parsed.keys };
    },
    async spendView() {
      return spendUsage();
    },
    async setSpendPool({ usd }: { readonly usd: number | undefined }) {
      if (usd !== undefined) {
        const error = weeklyPoolProblem(usd);
        if (error !== undefined) return { ok: false, error };
      }
      spendPool = usd;
      const spend = spendUsage();
      for (const socket of workspaceSockets(scope, mode.scenario))
        send(socket, { type: "session.spend", spend });
      return { ok: true, spend };
    },
  };
}

const byWorkspace = new Map<string, ReturnType<typeof workspaceSettings>>();

function settingsOf(scope: string) {
  const existing = byWorkspace.get(scope);
  if (existing !== undefined) return existing;
  const settings = workspaceSettings(scope);
  byWorkspace.set(scope, settings);
  return settings;
}

export const config: Feature = {
  select(scenario) {
    byWorkspace.clear();
    if (scenario === "s-config")
      byWorkspace.set(
        "",
        workspaceSettings("", { text: "record: true", by: "kim", at: 1_700_000_000_000 }, 50),
      );
  },
  workspaceDeleted(workspace) {
    byWorkspace.delete(workspace);
  },
  snapshot: (socket) => settingsOf(socket.data.workspace).snapshot(),
  api: [
    (request, { path, workspace }) => {
      if (path !== "/api/config") return undefined;
      const scope = workspace ?? "";
      const answer = configRoute(request, settingsOf(scope), "kim", workspace === undefined, json);
      return configReply(scope, request.method, answer);
    },
    (request, { path, workspace }) => {
      if (path !== "/api/spend") return undefined;
      const scope = workspace ?? "";
      const answer = spendRoute(
        request.method,
        () => request.text(),
        settingsOf(scope),
        "kim",
        json,
      );
      return spendReply(scope, request.method, answer);
    },
  ],
};
