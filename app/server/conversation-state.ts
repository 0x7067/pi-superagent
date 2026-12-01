import type { BotPicture } from "../../src/bot-identity.ts";
import { mode, type FixtureReceipt } from "./core.ts";
import { manyBots, MANY_SCENARIO } from "./features/many-bots.ts";

type FixtureChat = {
  id: number;
  title: string;
  rename?: string;
  said?: string;
  archived?: boolean;
  pinnedAt?: number;
  picture?: BotPicture;
  label?: string;
  members?: readonly number[];
};

type FixtureConversations = {
  connections: number;
  heldHistory?: { connection: number; receipt: FixtureReceipt<"conversation.entries"> };
  personChats: FixtureChat[];
  deletedChats: Set<number>;
  forks: Map<number, { title: string; parent: number; entries: unknown[]; request: string }>;
};

const workspaces = new Map<string, Map<string, FixtureConversations>>();

export function clearConversationState(workspace?: string): void {
  if (workspace === undefined) workspaces.clear();
  else workspaces.delete(workspace);
}

/** A scenario seeds each workspace independently, even when their conversation IDs match. */
export function conversationState(
  workspace: string,
  scenario = mode.scenario,
): FixtureConversations {
  let scenarios = workspaces.get(workspace);
  if (scenarios === undefined) {
    scenarios = new Map();
    workspaces.set(workspace, scenarios);
  }
  let state = scenarios.get(scenario);
  if (state === undefined) {
    const personChats: FixtureChat[] = scenario === MANY_SCENARIO ? manyBots() : [];
    if (scenario === "s-group-chat") {
      personChats.push(
        { id: 40, title: "Researcher", picture: "🔭" },
        { id: 41, title: "Launch", members: [1, 40] },
      );
    }
    if (scenario === "s-details") {
      personChats.push(
        { id: 40, title: "", rename: "Research", label: "Analyst", picture: "🔭" },
        { id: 41, title: "", rename: "Planning", members: [1, 40] },
      );
    }
    state = { connections: 0, personChats, deletedChats: new Set(), forks: new Map() };
    scenarios.set(scenario, state);
  }
  return state;
}
