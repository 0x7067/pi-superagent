// What waits for a person's answer: calls parked at the approvals gate, a bot's question, extensions to load, and the
// workspace's approval rules.
// Approval rules: approval.rules reads and changes the workspace's Auto Review and its rules, kept here per workspace;
// a change that loosens them answers code "confirm" until it is sent confirmed, as the Worker does.
// Approvals: s-approvals holds two calls parked at the approvals gate in the main conversation, as the Worker's activity
// graph carries them: a worker's GitHub comment a person asked for (no deadline, Always allow offered), and a message
// a routine drafted (expires, its words editable). approval.decide drops the call it answers from the graph, as a call
// that runs or ends leaves it.
//   GET  /test/decided/<taskId>/<decision>  200 only when the last approval.decide answered that task so; with
//                                           ?body=<words>, only when it carried those edited words too.
// Questions: s-question holds a question the main conversation's bot asked with `ask` (task 35, parked on the same
// signal, its answer the decision's body) and the Secure Form of s-form, so Needs you lists both; the person's
// workspaces are "Trip planning", where nothing waits, and "Taxes", where two things do.
// Extensions: s-extension holds two `load_extension` calls of the main conversation's bot parked on the person's
// approval (docs/adr/0003-extensions-and-laptops.md): a new extension, its code whole (task 37), and a changed one, its
// change since the person last approved it (task 38). approval.decide drops the call it answers, as in s-approvals.
import type { ApprovalRuleSummary } from "../../../src/protocol.ts";
import { json, send, workspaceSockets, type Feature } from "../core.ts";
import { task } from "./activity.ts";
import { manyActivity } from "./many.ts";
import { MANY_SCENARIO } from "./many-bots.ts";

/** The last approval.decide a client sent, and the calls answered in this test. */
let lastDecided: { taskId: number; decision: string; body?: string } | undefined;
type Approvals = {
  decided: Set<number>;
  autoReview: boolean;
  next: number;
  rules: ApprovalRuleSummary[];
};

const byWorkspace = new Map<string, Approvals>();

function approvalsIn(workspace: string): Approvals {
  let state = byWorkspace.get(workspace);
  if (state === undefined) {
    state = { decided: new Set(), autoReview: true, next: 0, rules: [] };
    byWorkspace.set(workspace, state);
  }
  return state;
}

const GATE = {
  status: "sleeping",
  phase: "call",
  signals: [{ signal: "app.approval", key: "decision" }],
};

/**
 * s-approvals' two parked calls, without the ones a person answered; s-chats and s-long-repo hold only the first, so
 * Needs you holds one card.
 */
const approvalGraph = (
  decidedTasks: ReadonlySet<number>,
  calls: readonly number[] = [31, 32],
): unknown => {
  const waiting = calls.filter((id) => !decidedTasks.has(id));
  if (waiting.length === 0) return { tasks: {} };
  return {
    tasks: Object.fromEntries(
      [
        task(30, "pi.generation", 1, {
          background: false,
          state: { status: "waiting", phase: "tools", on: waiting, policy: "allSettled" },
        }),
        task(31, "pi.tool", 1, {
          background: false,
          owner: 30,
          state: GATE,
          approval: {
            askedAt: 1_699_997_400_000,
            kind: "message",
            action: "gh pr comment",
            target: "#12",
            title: "Comment on pull request #12",
            inputs: [
              {
                label: "Message",
                value: "Thanks for the review, the retry now covers the deploy step.",
              },
              {
                label: "Command",
                value:
                  'gh pr comment 12 --body "Thanks for the review, the retry now covers the deploy step."',
              },
            ],
            tool: "bash",
            offerAlways: true,
          },
        }),
        task(32, "pi.tool", 1, {
          background: false,
          owner: 30,
          state: { ...GATE, until: 1_700_003_600_000 },
          approval: {
            askedAt: 1_699_999_200_000,
            kind: "message",
            action: "post_message",
            target: "#releases",
            title: "Post in #releases",
            inputs: [{ label: "Channel", value: "#releases" }],
            body: { field: "text", label: "Message", text: "Version 2.4 is out: faster deploys." },
            tool: "post_message",
            expiresAt: 1_700_003_600_000,
            offerAlways: true,
          },
        }),
      ]
        .map((each) => ({ each, id: (each as { id: number }).id }))
        .filter(({ id }) => id === 30 || waiting.includes(id))
        .map(({ each, id }) => [String(id), each]),
    ),
  };
};

/** s-question's question, which the bot of the main conversation asked with `ask`, until the person answers it. */
const questionGraph = (decidedTasks: ReadonlySet<number>): unknown => ({
  tasks: Object.fromEntries(
    decidedTasks.has(35)
      ? []
      : [
          [
            "34",
            task(34, "pi.generation", 1, {
              background: false,
              state: { status: "waiting", phase: "tools", on: [35], policy: "allSettled" },
            }),
          ],
          [
            "35",
            task(35, "pi.tool", 1, {
              background: false,
              owner: 34,
              state: GATE,
              approval: {
                askedAt: 1_699_998_000_000,
                kind: "question",
                action: "ask",
                title:
                  "Which branch should the release notes go to: main, or release/2.4 so they ship with the patch?",
                inputs: [],
                body: { field: "answer", label: "Your answer", text: "" },
                tool: "ask",
                offerAlways: false,
              },
            }),
          ],
        ],
  ),
});

/** s-extension's two extensions waiting for the person's approval, without the ones they answered. */
const extensionGraph = (decidedTasks: ReadonlySet<number>): unknown => {
  const waiting = [37, 38].filter((id) => !decidedTasks.has(id));
  if (waiting.length === 0) return { tasks: {} };
  return {
    tasks: Object.fromEntries([
      [
        "36",
        task(36, "pi.generation", 1, {
          background: false,
          state: { status: "waiting", phase: "tools", on: waiting, policy: "allSettled" },
        }),
      ],
      ...(waiting.includes(37)
        ? [
            [
              "37",
              task(37, "pi.tool", 1, {
                background: false,
                owner: 36,
                state: GATE,
                approval: {
                  askedAt: 1_699_996_800_000,
                  kind: "extension",
                  action: "load_extension",
                  target: "extensions/standup.js",
                  title: "Load the extension standup",
                  inputs: [
                    {
                      label: "Tools",
                      value: "standup_notes: Yesterday's merged pull requests, as standup notes",
                    },
                  ],
                  code: {
                    text: [
                      "export const tools = [",
                      "  {",
                      '    name: "notes",',
                      '    description: "Yesterday\'s merged pull requests, as standup notes",',
                      '    parameters: { type: "object", properties: {} },',
                      "    async execute(_args, { tools }) {",
                      "      const list = await tools.bash({",
                      '        command: "gh pr list --state merged --search merged:>=yesterday --json title",',
                      "      });",
                      '      return JSON.parse(list).map((pr) => `- ${pr.title}`).join("\\n");',
                      "    },",
                      "  },",
                      "];",
                    ].join("\n"),
                    diff: false,
                  },
                  tool: "load_extension",
                  offerAlways: false,
                },
              }),
            ],
          ]
        : []),
      ...(waiting.includes(38)
        ? [
            [
              "38",
              task(38, "pi.tool", 1, {
                background: false,
                owner: 36,
                state: GATE,
                approval: {
                  askedAt: 1_699_997_100_000,
                  kind: "extension",
                  action: "load_extension",
                  target: "extensions/triage.js",
                  title: "Load the changed extension triage",
                  inputs: [{ label: "Tools", value: "triage_label: Label an issue by its area" }],
                  code: {
                    text: [
                      "⋯",
                      "    async execute({ issue }, { tools }) {",
                      "      const area = await guess(issue, tools);",
                      "-     await tools.bash({ command: `gh issue edit ${issue} --add-label ${area}` });",
                      '+     if (area === undefined) return "No area fits.";',
                      "+     await tools.bash({ command: `gh issue edit ${issue} --add-label area:${area}` });",
                      "      return `Labelled ${area}`;",
                      "    },",
                      "⋯",
                    ].join("\n"),
                    diff: true,
                  },
                  tool: "load_extension",
                  offerAlways: false,
                },
              }),
            ],
          ]
        : []),
    ]),
  };
};

function activityOf(scenario: string, decided: ReadonlySet<number>): unknown {
  if (scenario === "s-approvals") return approvalGraph(decided);
  if (scenario === "s-question") return questionGraph(decided);
  if (scenario === "s-extension") return extensionGraph(decided);
  if (scenario === MANY_SCENARIO) return manyActivity(decided);
  if (scenario === "s-chats" || scenario === "s-long-repo") return approvalGraph(decided, [31]);
  return undefined;
}

export const approvals: Feature = {
  select() {
    byWorkspace.clear();
    lastDecided = undefined;
  },
  workspaceDeleted(workspace) {
    byWorkspace.delete(workspace);
  },
  snapshot(socket) {
    const { id, workspace } = socket.data;
    const activity = activityOf(id, approvalsIn(workspace).decided);
    return activity === undefined ? {} : { activity };
  },
  commands: {
    "approval.decide"(socket, command, result) {
      // As the Worker does: the answer is the parked call's signal, and the call leaves the graph as it runs or ends.
      lastDecided = {
        taskId: command.taskId,
        decision: command.decision,
        ...(command.body === undefined ? {} : { body: command.body }),
      };
      const { id, workspace } = socket.data;
      const { decided } = approvalsIn(workspace);
      decided.add(command.taskId);
      send(socket, { ...result, ok: true });
      const activity = activityOf(id, decided);
      if (activity !== undefined)
        for (const peer of workspaceSockets(workspace, id))
          send(peer, { type: "session.activity", activity });
    },
    "approval.rules"(socket, command, result) {
      // As the Worker does: a change that lets more run without asking (an Allow rule, a removal, Auto Review off) is
      // held until the person confirms it, and every answer carries the rules after it.
      const { change } = command;
      const loosens =
        change !== undefined &&
        ((change.action === "add" && change.effect === "allow") ||
          change.action === "remove" ||
          (change.action === "auto_review" && !change.on));
      if (loosens && command.confirmed !== true) {
        send(socket, {
          ...result,
          ok: false,
          error: {
            code: "confirm",
            message: "This lets more run without asking: confirm it first.",
          },
        });
        return;
      }
      const approvalRules = approvalsIn(socket.data.workspace);
      if (change?.action === "add") {
        approvalRules.next += 1;
        approvalRules.rules.push({
          id: String(approvalRules.next),
          effect: change.effect,
          when: change.when,
          tool: change.tool,
          ...(change.operation === undefined ? {} : { operation: change.operation }),
        });
      } else if (change?.action === "remove") {
        approvalRules.rules = approvalRules.rules.filter(({ id }) => id !== change.id);
      } else if (change?.action === "auto_review") {
        approvalRules.autoReview = change.on;
      }
      send(socket, {
        ...result,
        ok: true,
        rules: { autoReview: approvalRules.autoReview, rules: approvalRules.rules },
      });
    },
  },
  open: [
    (request, { url }) => {
      const decided = /^\/test\/decided\/(\d+)\/(\w+)$/.exec(url.pathname);
      if (decided !== null && request.method === "GET") {
        const body = url.searchParams.get("body");
        const holds =
          lastDecided?.taskId === Number(decided[1]) &&
          lastDecided.decision === decided[2] &&
          (body === null || lastDecided.body === body);
        return json({ holds, last: lastDecided ?? null }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
};
