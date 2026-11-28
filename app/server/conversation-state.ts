import { mode, type FixtureReceipt } from "./core.ts";

type FixtureChat = {
  id: number;
  title: string;
  rename?: string;
  said?: string;
  archived?: boolean;
  pinnedAt?: number;
  picture?: string;
  label?: string;
  members?: number[];
};

export const MANY_SCENARIO = "s-many";

const MANY_BOTS: readonly FixtureChat[] = [
  { id: 2, title: "Release notes", picture: "📚", said: "Both drafts are ready for 2.4." },
  { id: 3, title: "Triage inbox", picture: "🦉", said: "Sorted 12 new issues by area." },
  { id: 4, title: "Fix login redirect", picture: "🛠️", said: "Tests failed on auth/callback" },
  { id: 5, title: "Flaky checkout test", picture: "🐝", said: "Timed out after 20 min" },
  { id: 6, title: "Rate limit", picture: "🧭", said: "Adding the limit" },
  { id: 7, title: "Tidy the docs", picture: "🌱", said: "Tidied 4 pages this morning." },
  { id: 8, title: "Tech news brief", picture: "📈", said: "Today's brief is in your inbox." },
  { id: 9, title: "Weekly digest", picture: "🦊", said: "Last week's digest went out Monday." },
  {
    id: 10,
    title: "Design review",
    members: [7, 11],
    pinnedAt: 1_699_000_000_000,
    said: "Mocks are in the doc",
  },
  {
    id: 11,
    title: "Bump the dependencies",
    picture: "🎨",
    said: "Checking which packages are behind.",
  },
  { id: 12, title: "Changelog", picture: "📚", said: "Collecting the merged pull requests." },
  { id: 13, title: "Release checklist", picture: "🔭", said: "Running the release checks." },
  {
    id: 14,
    title: "Onboarding emails",
    picture: "🐙",
    pinnedAt: 1_699_100_000_000,
    said: "Sent the welcome series to 3 test users",
  },
  { id: 15, title: "Invoice chaser", picture: "📈", said: "Two invoices are past due." },
  { id: 16, title: "Standup notes", picture: "🦉", said: "Notes for Tuesday are posted." },
  { id: 17, title: "SEO audit", picture: "🔭", said: "Found 6 pages without a description." },
  { id: 18, title: "Contract review", picture: "📚", said: "The renewal clause changed." },
  { id: 19, title: "Hiring pipeline", picture: "🌱", said: "Three candidates moved to onsite." },
  { id: 20, title: "Expense report", picture: "📈", said: "October's report is filed." },
  { id: 21, title: "Podcast notes", picture: "🎨", said: "Show notes for episode 42 are drafted." },
  { id: 22, title: "Translate docs", picture: "🦊", said: "The Portuguese pages are done." },
  { id: 23, title: "Bug bash", picture: "🐝", said: "Filed 9 bugs from the session." },
  { id: 24, title: "Customer calls", picture: "🐙", said: "Summarised Friday's two calls." },
  { id: 25, title: "Data export", picture: "🛠️", said: "The CSV export is in the drive." },
  { id: 26, title: "Status page", picture: "🧭", said: "All systems normal." },
  { id: 27, title: "Pricing page", picture: "🎨", said: "Updated the plan comparison table." },
  { id: 28, title: "Team lunch", picture: "🌱", said: "Booked Thursday at 12:30." },
  {
    id: 29,
    title: "Old experiment",
    picture: "🔭",
    archived: true,
    said: "Nothing more to try here.",
  },
  {
    id: 30,
    title: "Archived scraper",
    picture: "🐙",
    archived: true,
    said: "The site blocks scraping now.",
  },
];

type FixtureConversations = {
  connections: number;
  heldHistory?: FixtureReceipt<"conversation.entries">;
  personChats: FixtureChat[];
  deletedChats: Set<number>;
  forks: Map<number, { title: string; parent: number; entries: unknown[] }>;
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
    const personChats: FixtureChat[] =
      scenario === MANY_SCENARIO
        ? MANY_BOTS.map((bot) => ({
            ...bot,
            ...(bot.members === undefined ? {} : { members: [...bot.members] }),
          }))
        : [];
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
