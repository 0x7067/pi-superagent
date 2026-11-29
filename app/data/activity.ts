import type { Result, Sources } from "../app.contract.d.ts";
import { buildActivity, type ActivityUnit } from "../shared/client/activity-tree.ts";
import {
  MAIN_BOT_NAME,
  ROOT_CONVERSATION_ID,
  type ActivityGraph,
  type ConversationSummary,
} from "../shared/protocol.ts";
import { conversationLabel } from "./conversations.ts";

const workOf = (
  unit: ActivityUnit,
  summary: ConversationSummary | undefined,
): Result<"follow">["work"][number] => {
  const title =
    unit.conversationId === ROOT_CONVERSATION_ID
      ? MAIN_BOT_NAME
      : unit.role === "subagent"
        ? unit.label === ""
          ? "Subagent"
          : `Subagent: ${unit.label}`
        : summary === undefined
          ? `Conversation ${unit.conversationId}`
          : conversationLabel(summary, true);
  return {
    id: unit.conversationId,
    kind: "chat",
    title,
    doing: unit.doing,
    section: unit.section,
    wakeAt: unit.wakeAt,
    // A subagent's work folds under the conversation that started it.
    parent: unit.role === "subagent" ? (summary?.owner?.conversationId ?? 0) : 0,
  };
};

const pulseOf = (units: readonly ActivityUnit[]): string => {
  const background = units.filter((unit) => unit.section === "working" && unit.role === "subagent");
  if (background.length === 0) return "";
  const first = background[0]!;
  if (background.length === 1)
    return first.label === "" ? "Subagent working…" : `Subagent: ${first.label}`;
  return `${background.length} background tasks active`;
};

/** Project the task graph once for the Activity sheet and sidebar. */
export function activityView(
  graph: ActivityGraph | undefined,
  conversations: readonly ConversationSummary[],
): Pick<Result<"follow">, "activityLoaded" | "work" | "pulseLabel"> {
  const { loaded, units } = buildActivity(graph);
  if (units.length === 0) return { activityLoaded: loaded, work: [], pulseLabel: "" };
  const byId = new Map<number, ConversationSummary>();
  for (const summary of conversations) {
    if (!byId.has(summary.id)) byId.set(summary.id, summary);
  }
  return {
    activityLoaded: loaded,
    work: units.map((unit) => workOf(unit, byId.get(unit.conversationId))),
    pulseLabel: pulseOf(units),
  };
}

type WorkingChildren = Result<"groupWorkingSidebar">["rows"][number]["subagents"];

/** One group per visible working bot, in the sidebar's order. */
export const activitySources = {
  groupWorkingSidebar: ([scope, bots, work]) => {
    const groups = new Map<number, { first?: string; subagents: WorkingChildren }>();
    for (const { r } of bots) groups.set(r.id, { subagents: [] });
    let count = bots.length;
    for (const unit of work) {
      const bot = groups.get(unit.id);
      if (bot !== undefined) bot.first ??= unit.doing;
      if (unit.parent === 0) continue;
      const parent = groups.get(unit.parent);
      if (parent !== undefined) {
        parent.first ??= unit.doing;
        parent.subagents.push(unit);
        count++;
      }
    }
    return {
      scope,
      count,
      rows: bots.map((bot) => {
        const group = groups.get(bot.r.id);
        return { bot, claim: group?.first || bot.claim, subagents: group?.subagents ?? [] };
      }),
    };
  },
} satisfies Pick<Sources, "groupWorkingSidebar">;
