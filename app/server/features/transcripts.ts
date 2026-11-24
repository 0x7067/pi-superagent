// What each scenario's conversations hold: the view a socket is sent on connect or when a conversation is opened.
// Scenarios with tools: s-tools holds a request with a finished result, a failed one with diagnostics, a call with no result and
// no run to answer it, and a result without its request; s-toolrun has a run in flight, with a call running, one done and
// one waiting.
// s-new is a workspace just made: its Main's conversation holds nothing yet.
// s-zone holds three user and assistant entries at 2023-11-04 20:00, 2023-11-14 22:15 and 2023-11-15 00:10 UTC.
// s-laptop holds a turn that ran one command on the person's laptop and one on the cloud computer, and its /api/machine
// lists two connected machines; s-laptop-no-disk lists them beside a computer that did not answer.
// s-dupe holds one assistant entry whose two tool calls share an id. s-group holds two assistant entries that call tools
// with nothing but their own words between them: one group of nine calls, more than a long group shows at once. s-split
// holds a call, the assistant's own words and a second call, so each call stays an entry of its own.
// Sessions with every kind of entry (s-kinds), and a run in flight with a retry and queued messages (s-queue).
// Retired work items: s-work holds a main conversation and the conversations eight work items ran in before the coding
// agent left the core, readable as history; conversation 8 carries the quiet machine line a control wrote there.
// s-work-history adds the failed item's original request and setup failure to its durable conversation view.
// s-work-preparing has the request before setup finishes; an earlier model failure is still in pi.live.
// s-computer holds a turn in which the bot handed the person the browser's screen with browser_take_over.
// s-nudge holds a turn the model ended with nothing, the host's nudge after it, and the answer that followed.
// s-decided holds a turn with two calls a person answered on their approval cards: a push they allowed and a comment
// they denied, each answer kept where it was asked (app.approval-decided), then the bot's answer.
// s-trigger holds a turn in which the bot made an event trigger: its result's details carry the URL, the key and the
// trigger's email address.
// s-said holds Main and a bot, "Release notes", that each answered in Markdown: the snapshot lists each with one line
// of the last thing it said, as plain text, as the Worker lists it (src/said.ts). A message to Main there is answered in
// Markdown, and every socket is sent Main's row with that answer's line (conversation.created), as the Worker sends it.
// s-group-chat holds a group, Launch, of Main and the person's bot Researcher (40), where each answered the person.
// s-group-member holds Main's own chat after it took a turn for a group: the group's message reached it as its input
// (app.group-relay) and it answered there, between two exchanges with the person, which are all its chat shows.
// s-group-triggers holds Main's own chat after two of a group's turns, each of which made a trigger.
// s-script-image holds a turn whose script took a screenshot and showed it with image(): the result carries the image,
// as code mode gives it to the model, and the bot says it is above.
// s-quiet holds a main conversation and a second one, so nothing waits for a person. s-people adds to it two people's
// prompts, the speaker named in front as the host writes it, and a message handed to a retired work item's worker.
// Sessions with an image: s-images holds a person's message that carries a chart, and a queued message with one.
// s-quote holds an agent's long answer, a teammate's message, and a request that already carries the quote it answers.
// Sessions with history: s-history opens on its newest entries, with older ones to load; s-gap opens on its oldest
// two and, after a reconnect, on its newest, leaving the entries between as a gap to fill.
//   POST /test/stage {"n": n}               s-send's sent message moves to stage n (see `view`), on every socket.
//   POST /test/finish                       the streamed answer of session s-stream is committed.
import { PORT, json, send, sockets, type Feature, type Socket } from "../core.ts";
import {
  append,
  assistant,
  image,
  message,
  range,
  requesting,
  resulting,
  spent,
  stamp,
  user,
  type Call,
} from "../entries.ts";
import { EMBEDDED_PAGE, RELEASE_NOTES_PAGE } from "./library.ts";

/** The host's nudge after an empty answer, as src/protocol.ts's EMPTY_ANSWER_NUDGE says it to the model. */
const EMPTY_ANSWER_NUDGE =
  "Your last turn ended with no words for the person and no tool call, so they saw nothing. Carry on: call the tool " +
  "you meant to call, or answer them.";
/** The key s-trigger's create_trigger made, which its result's details carry for the person. */
const TRIGGER_KEY = "pst_7f3a9c2e5b1d4f6a8c0e2b4d6f8a1c3e5b7d9f0a2c4e6b8d1f3a5c7e9b0d2f4a";
/** The email alias s-trigger's create_trigger made: mail to the workspace's address with it as the `+tag` fires it. */
const TRIGGER_EMAIL_ALIAS = "1-6e2d9a4c8b1f3e5a7c9d0b2f4a6c8e1d";
// The conversations forked from a message in this run: what every socket of a scenario sees, as the session's real
// store would.
export const forkedViews = new Map<number, unknown[]>();

const failedWorkError = "The sandbox ran out of disk before the branch was pushed.";
export const isWorkHistory = (id: string): boolean =>
  id === "s-work-history" || id === "s-work-preparing";

/** A conversation's view as a socket sends it on connect or when the conversation is opened. */
let sendStage = 0;
/** s-send's stage, which a prompt.submit there and POST /test/stage move on. */
export const setSendStage = (stage: number): void => {
  sendStage = stage;
};
export const view = (socket: Socket, conversationId: number): unknown => {
  let entries: unknown[] =
    conversationId === 2
      ? [
          user(2, 2, "Free the runner's disk before tonight's export."),
          assistant(3, 2, "Cleared 38 GB of old build caches; the export has room now."),
        ]
      : conversationId > 2
        ? []
        : [
            user(2, 1, "Is the disk fix in?"),
            assistant(3, 1, "Yes, it merged this morning in #212."),
          ];
  // A conversation a fork made: the history up to its message, then the direction that opened it.
  const forked = forkedViews.get(conversationId);
  if (forked !== undefined) entries = forked;
  // A workspace just made: its Main has said nothing yet, and nobody has asked it anything.
  if (socket.data.id === "s-new" && conversationId === 1) entries = [];
  const docs: Record<string, unknown> = {};
  if (socket.data.id === "s-stream" && conversationId === 1) {
    entries = [user(2, 1, "Run the work")];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 0 },
      generation: { attempt: 1, message: message("Reading the change first.") },
    };
  }
  // A conversation whose paragraphs are one word each, so a double click selects exactly that word.
  if (socket.data.id === "s-select" && conversationId === 1) {
    entries = [
      user(2, 1, "Retry"),
      assistant(3, 1, "Deploy"),
      assistant(4, 1, "First words.\n\nSecond words."),
    ];
  }
  if (socket.data.id === "s-turn-edges" && conversationId === 1) {
    const read = { id: "partial", name: "read", arguments: { path: "notes.txt" } };
    const relay = { id: "sent", name: "work_item_message", arguments: { id: "12" } };
    const check = { id: "check", name: "work_items", arguments: {} };
    const tail = { id: "tail", name: "read", arguments: { path: "status.txt" } };
    entries = [
      requesting(2, "", [read]),
      resulting(3, read, "The earlier work."),
      user(4, 1, "Morning."),
      assistant(5, 1, "Morning.", spent),
      user(6, 1, "Scheduled instruction due now: Check the work"),
      {
        id: 7,
        conversationId: 1,
        kind: "pi.system",
        model: [
          { role: "system", content: "Current time: 2023-11-14T22:16Z.", timestamp: stamp(7) },
        ],
      },
      requesting(8, "", [check], spent),
      resulting(9, check, "Still working."),
      user(10, 1, "Tell the worker."),
      assistant(11, 1, "I will."),
      requesting(12, "", [relay]),
      resulting(13, relay, "Message sent."),
      user(14, 1, "Check status."),
      assistant(15, 1, "Let me check."),
      requesting(16, "", [tail]),
      resulting(17, tail, "Ready."),
    ];
    docs["pi.live"] = {
      runFailure: { taskId: 5, reason: "model_error", detail: "quota exceeded" },
    };
  }
  if (socket.data.id === "s-failed" && conversationId === 1) {
    docs["pi.live"] = {
      runFailure: { taskId: 5, reason: "model_error", detail: "quota exceeded" },
    };
  }
  if (isWorkHistory(socket.data.id) && conversationId === 6) {
    docs["pi.live"] = {
      runFailure: {
        taskId: 40,
        first: 39,
        reason: "model_error",
        detail: "an older model failure",
      },
    };
    entries = [
      {
        id: 41,
        conversationId,
        kind: "app.person-input",
        data: { author: "lena", text: "Please tidy the chat.", images: [], at: stamp(41) },
      },
    ];
    if (socket.data.id === "s-work-history")
      entries.push({
        id: 42,
        conversationId,
        kind: "app.work-item-failure",
        data: {
          message: "I could not set up the repository in my sandbox.",
          error: failedWorkError,
          at: stamp(42),
        },
      });
  }
  // s-work's held item: the main agent's hold, as the quiet machine line its control wrote in the conversation.
  if (socket.data.id === "s-work" && conversationId === 8) {
    entries = [
      {
        id: 2,
        conversationId,
        kind: "app.work-item-note",
        data: { text: "On hold for ada until the product design is settled.", at: stamp(2) },
      },
    ];
  }
  if (socket.data.id === "s-tools" && conversationId === 1) {
    entries = [
      user(2, 1, "Check the build"),
      requesting(3, "Let me look.", [{ id: "ok", name: "read", arguments: { path: "build.log" } }]),
      resulting(4, { id: "ok", name: "read" }, "Build passed.\n\nAll 12 suites green.", {
        details: { lines: 2 },
        nestedCalls: {
          calls: [{ id: "n1", name: "stat", status: "ok" }],
          complete: true,
        },
      }),
      requesting(5, "", [{ id: "bad", name: "deploy", arguments: { env: "prod" } }]),
      resulting(6, { id: "bad", name: "deploy" }, "Deploy refused", {
        isError: true,
        diagnostics: [{ severity: "warn", code: "quota", message: "Quota exceeded" }],
      }),
      requesting(7, "", [{ id: "gone", name: "lint", arguments: {} }]),
      resulting(8, { id: "orphan", name: "notify" }, "Sent."),
    ];
  }
  // The agent's own CI reads: a gh command and the wrapper over it, each with its own words in a capsule.
  if (socket.data.id === "s-gh" && conversationId === 1) {
    entries = [
      user(2, 1, "Is main green?"),
      requesting(3, "", [
        {
          id: "g1",
          name: "gh",
          arguments: { command: "gh api /repos/acme/web/commits/main/check-runs" },
        },
        { id: "c1", name: "ci_runs", arguments: { ref: "main" } },
      ]),
      resulting(4, { id: "g1", name: "gh" }, "main is green: 4 checks passed."),
      resulting(
        5,
        { id: "c1", name: "ci_runs" },
        "Workflow runs for main (3a2a0b6):\n- CI completed, success.",
      ),
    ];
  }
  if (socket.data.id === "s-toolrun" && conversationId === 1) {
    entries = [
      user(2, 1, "Run the checks"),
      requesting(3, "", [
        { id: "run", name: "shell", arguments: { cmd: "make test" } },
        { id: "wait", name: "shell", arguments: { cmd: "make lint" } },
        { id: "end", name: "read", arguments: { path: "a.txt" } },
      ]),
    ];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 1 },
      tools: [
        {
          callId: "run",
          name: "shell",
          status: "running",
          taskId: 8,
          output: "compiling",
          details: { pid: 7 },
        },
        { callId: "end", name: "read", status: "done", taskId: 9, output: "contents" },
      ],
    };
  }
  if (socket.data.id === "s-kinds" && conversationId === 1) {
    entries = [
      user(2, 1, "First paragraph\n\nSecond paragraph"),
      assistant(3, 1, "Hello."),
      {
        id: 4,
        conversationId: 1,
        kind: "pi.system",
        model: [
          {
            role: "system",
            content: "Rules",
            sections: { notes: "Be brief" },
            timestamp: stamp(4),
          },
        ],
      },
      user(5, 1, "Scheduled instruction due now: Water the plants"),
      {
        id: 6,
        conversationId: 1,
        kind: "pi.compaction",
        head: 6,
        model: [
          { role: "user", content: "<summary>\nEarlier work.\n</summary>", timestamp: stamp(6) },
        ],
        data: { reason: "threshold" },
      },
      { id: 7, conversationId: 1, kind: "pi.reset", head: 7 },
      { id: 8, conversationId: 1, kind: "app.custom", data: { a: 1 } },
      { id: 9, conversationId: 1, kind: "app.bare" },
      {
        id: 10,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            ...message("", 10),
            content: [],
            stopReason: "error",
            errorMessage: "The model failed",
          },
        ],
      },
    ];
  }
  if (socket.data.id === "s-fork" && conversationId === 4) {
    // #7 forked from a message of #3: the history up to that message, then the fork's own work.
    entries = [
      user(2, 4, "Fix the billing bug by retrying the charge."),
      assistant(3, 4, "I retried the charge in the webhook handler."),
    ];
  }
  if (socket.data.id === "s-rich-reply" && conversationId === 1)
    entries = [
      user(2, 1, "Compare three note-taking apps, then show me the files."),
      assistant(
        3,
        1,
        [
          "## Three ways to take notes[^source]\n[^source]: https://example.com/compatibility\n\nThe **offline** choice depends on your workflow. See [the guide][^docs] or [closing bracket \\] syntax](https://example.com/regex).",
          "| App | Price | Offline use | Export |\n| --- | --- | --- | --- |\n| **Obsidian** | Free | Local files | Markdown |\n| [Notion][^notion] | Free tier | Selected pages | Markdown and CSV |\n| Evernote | Free tier | Varies by plan | ENEX and HTML |",
          "```python\nprint('first line')\n\nprint('last line')\n```",
          `![Comparison chart](http://127.0.0.1:${PORT}/qa/chart.png)`,
          `[Quick demo](http://127.0.0.1:${PORT}/qa/demo.mp4)`,
          `[Listen to the notes](http://127.0.0.1:${PORT}/qa/notes.mp3)`,
          `[Download the report](http://127.0.0.1:${PORT}/qa/report.pdf)`,
          "![Vendor diagram](https://media.example.com/vendor.png)",
          'Write `[^source]` to cite a note. See [`[` operator][^docs] and [`]` operator][^docs] plus [title](https://example.com/title "What does ( mean?"). Another source[^example]. Search [backslash](https://example.com/search?q=foo\\\\.bar).',
          "[Markdown formatting guide](https://example.com/markdown)",
          "[Remote recording](https://media.example.com/interview.mp3)",
          "[Diagram on GitHub](https://github.com/acme/docs/blob/main/diagram.png)",
          "The **comparison chart** below shows the trade-offs.\n![Chart with an adjacent caption](/qa/chart.png) >50% of respondents chose Obsidian.\n_Use the chart to choose._ Use `color:\n#336699` for the original palette. See [the release notes for\n2. March](https://example.com/releases). See [patterns for\nlogs: **`\\[warn\\]\n\\[error\\]`**](https://example.com/logs). See [www.example.com`/api\n  /v2`](https://example.com/api).",
          "![First view](/qa/chart.png) ![Second view](https://media.example.com/second.png)",
          "Leave the code span `![literal](/qa/chart.png)` as text.",
          "1. Review ![The chart in the checklist](/qa/chart.png) before choosing.\n2. Compare the limits.",
          "[^notion]: https://notion.so\n[^docs]: https://example.com/notes-guide\n[^example]: https://example.com/second-source\n[^example]: https://example.com/repeated",
        ].join("\n\n"),
      ),
    ];
  if (socket.data.id === "s-said" && conversationId === 1)
    entries = [
      user(2, 1, "[kim]\nWhere is the deploy?"),
      assistant(3, 1, "**Deployed** to [staging](https://staging.example), see the _notes_."),
    ];
  if (socket.data.id === "s-said" && conversationId === 2)
    entries = [
      user(2, 2, "[kim]\nDraft the release notes"),
      assistant(3, 2, "## Release notes\n- `v2` is ready: **fixes** and features."),
    ];
  if (socket.data.id === "s-group-chat" && conversationId === 41) {
    const posted = (id: number, from: number, name: string, picture: string, text: string) => ({
      id,
      conversationId,
      kind: "app.bot-post",
      data: { from, name, picture, text, at: stamp(id) },
    });
    entries = [
      {
        id: 2,
        conversationId,
        kind: "app.person-input",
        data: { author: "kim", text: "Plan the launch post.", images: [], at: stamp(2) },
      },
      posted(
        3,
        40,
        "Researcher",
        "🔭",
        "Three sources found: the changelog, the beta notes and the pricing page.",
      ),
      posted(4, 1, "Main", "🤖", "I will draft from those and share it here."),
    ];
  }
  if (socket.data.id === "s-group-member" && conversationId === 1) {
    const relayed = "[group Launch · id 41 · hop 1] kim:\nPlan the launch post.";
    entries = [
      user(2, 1, "[kim]\nMorning."),
      assistant(3, 1, "Morning, kim."),
      {
        id: 4,
        conversationId: 1,
        kind: "app.group-relay",
        data: { group: 41, hop: 1, from: "kim", text: "Plan the launch post." },
        model: [{ role: "user", content: relayed, timestamp: stamp(4) }],
      },
      assistant(5, 1, "Posted my plan in the group."),
      user(6, 1, "[kim]\nAnything new?"),
      assistant(7, 1, "Nothing since this morning."),
    ];
  }
  if (socket.data.id === "s-group-triggers" && conversationId === 1) {
    // Two of the group's turns each made a trigger: the cards stay in Main's own chat, and the group's words and the
    // other calls beside them do not.
    const relay = (id: number, hop: number, text: string) => ({
      id,
      conversationId: 1,
      kind: "app.group-relay",
      data: { group: 41, hop, from: "kim", text },
      model: [
        {
          role: "user",
          content: `[group Launch · id 41 · hop ${hop}] kim:\n${text}`,
          timestamp: stamp(id),
        },
      ],
    });
    const made = (id: number, call: string, name: string, key: string) =>
      resulting(id, { id: call, name: "create_trigger" }, `Made trigger ${name}.`, {
        details: {
          id: name,
          url: `https://agent.example/api/hooks/${name}`,
          key,
          emailAlias: "",
          email: "",
          instruction: "Post the deploy",
        },
      });
    entries = [
      user(2, 1, "[kim]\nMorning."),
      assistant(3, 1, "Morning, kim."),
      relay(4, 1, "Make a webhook for staging deploys."),
      requesting(5, "Making the staging webhook for Launch.", [
        { id: "t1", name: "create_trigger", arguments: { instruction: "Post the deploy" } },
        { id: "r1", name: "read", arguments: { path: "deploy.md" } },
      ]),
      made(6, "t1", "1-staging", "pst_staging"),
      resulting(7, { id: "r1", name: "read" }, "Deploys go out at noon."),
      assistant(8, 1, "Posted the staging webhook in Launch."),
      relay(9, 2, "And one for production."),
      requesting(10, "", [
        { id: "t2", name: "create_trigger", arguments: { instruction: "Post the deploy" } },
      ]),
      made(11, "t2", "1-production", "pst_production"),
      assistant(12, 1, "Posted the production webhook in Launch."),
    ];
  }
  if (socket.data.id === "s-script-image" && conversationId === 1) {
    const script = {
      id: "s1",
      name: "codemode",
      arguments: { code: "image(await tools.browser_screenshot({}));" },
    };
    const ran = resulting(3, script, "Script completed");
    entries = [
      user(2, 1, "[kim]\nShow me the page in a script."),
      requesting(3, "", [script]),
      {
        ...ran,
        id: 4,
        model: [{ ...ran.model[0]!, content: [...ran.model[0]!.content, image()] }],
      },
      assistant(5, 1, "The screenshot is above."),
    ];
  }
  if (socket.data.id === "s-people" && conversationId === 1) {
    // Prompts the host attributes to a speaker, and a message handed to a work item's worker.
    entries = [
      user(2, 1, "[kim]\nPlease pass the dependency bump on."),
      user(3, 1, "[lena]\nI can take the review after lunch."),
      requesting(4, "Passing it on.", [
        { id: "m1", name: "work_item_message", arguments: { id: "20", message: "Bump it" } },
      ]),
      resulting(5, { id: "m1", name: "work_item_message" }, "Queued."),
      // A message the tool refused: the subagent had already finished.
      requesting(6, "Telling the subagent.", [
        { id: "m2", name: "subagent_message", arguments: { id: "gone", message: "Stop" } },
      ]),
      resulting(7, { id: "m2", name: "subagent_message" }, "No running subagent named gone", {
        isError: true,
      }),
    ];
  }
  if (socket.data.id === "s-nudge" && conversationId === 1) {
    // A turn the model first ended with nothing to show: the host nudged it, as a user message, and it answered.
    entries = [
      user(2, 1, "[kim]\nWhat does the plan say?"),
      assistant(3, 1, ""),
      {
        id: 4,
        conversationId: 1,
        kind: "pi.user",
        model: [{ role: "user", content: EMPTY_ANSWER_NUDGE, timestamp: stamp(4) }],
      },
      assistant(5, 1, "The plan ships the retry on Friday."),
    ];
  }
  if (["s-chat-connect", "s-chat-connect-token"].includes(socket.data.id) && conversationId === 1) {
    const token = socket.data.id === "s-chat-connect-token";
    const app = token ? "slack" : "linear";
    const title = token ? "Slack" : "Linear";
    entries = [
      user(2, 1, token ? "Find the update in Slack." : "Find the issue in Linear."),
      requesting(3, "", [{ id: "app1", name: "request_app", arguments: { app } }]),
      resulting(4, { id: "app1", name: "request_app" }, `Offered ${title} setup in chat.`, {
        details: {
          app,
          title,
          line: token ? "Read channels and post messages" : "Manage issues and projects",
        },
      }),
      assistant(
        5,
        1,
        token
          ? "Connect Slack so I can look for the update."
          : "Connect Linear so I can look for the issue.",
      ),
    ];
  }
  if (socket.data.id === "s-embed" && conversationId === 1) {
    // Main published an embedded page: the result's details name it, and the Library holds it as embedded.
    entries = [
      user(2, 1, "[kim]\nMake me a launch checklist I can tick off here."),
      requesting(3, "", [
        {
          id: "e1",
          name: "publish_page",
          arguments: { title: EMBEDDED_PAGE.title, path: "checklist", embed: true },
        },
      ]),
      resulting(
        4,
        { id: "e1", name: "publish_page" },
        'Published the page "Launch checklist" as p50, from /home/user/checklist (1 file).',
        {
          details: {
            id: EMBEDDED_PAGE.id,
            kind: "page",
            title: EMBEDDED_PAGE.title,
            files: 1,
            bytes: 512,
            updated: false,
            embed: true,
          },
        },
      ),
      assistant(5, 1, "Here it is. Press a step's button when it is done."),
      // A later turn shows a second page, drawn once the Library holds it (POST /test/publish {"id": "p51"}).
      user(6, 1, "[kim]\nDraft the release notes for me to approve here."),
      requesting(7, "", [
        {
          id: "e2",
          name: "publish_page",
          arguments: { title: RELEASE_NOTES_PAGE.title, path: "notes", embed: true },
        },
      ]),
      resulting(
        8,
        { id: "e2", name: "publish_page" },
        'Published the page "Release notes" as p51, from /home/user/notes (1 file).',
        {
          details: {
            id: RELEASE_NOTES_PAGE.id,
            kind: "page",
            title: RELEASE_NOTES_PAGE.title,
            files: 1,
            bytes: 512,
            updated: false,
            embed: true,
          },
        },
      ),
      assistant(9, 1, "The notes are ready to approve."),
    ];
  }
  if (socket.data.id === "s-trigger" && conversationId === 1) {
    // The bot made an event trigger: the model read the URL, and the key is in the result's details alone.
    const url = "https://agent.example/api/hooks/1-0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    entries = [
      user(2, 1, "[kim]\nWhen Sentry reports a new issue, triage it here."),
      requesting(3, "", [
        {
          id: "t1",
          name: "create_trigger",
          arguments: { instruction: "Triage the new Sentry issue" },
        },
      ]),
      resulting(
        4,
        { id: "t1", name: "create_trigger" },
        `Made trigger 1-0a1b. A sender POSTs to ${url} with the header "Authorization: Bearer <key>".`,
        {
          details: {
            id: "1-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
            url,
            key: TRIGGER_KEY,
            emailAlias: TRIGGER_EMAIL_ALIAS,
            email: `kim+${TRIGGER_EMAIL_ALIAS}@mail.example`,
            instruction: "Triage the new Sentry issue",
          },
        },
      ),
      assistant(5, 1, "Point Sentry's webhook at the URL, and copy the key from the card."),
    ];
  }
  if (socket.data.id === "s-decided" && conversationId === 1) {
    // As src/approvals.ts writes a person's answer: a passive entry beside the call, outside the model's context.
    const decided = (id: number, decision: "allowed" | "denied", title: string) => ({
      id,
      conversationId: 1,
      kind: "app.approval-decided",
      data: { decision, title, at: stamp(id) },
    });
    const push = {
      id: "p1",
      name: "bash",
      arguments: { command: "git push origin fix/retry-deploy" },
    };
    const comment = {
      id: "p2",
      name: "bash",
      arguments: { command: 'gh pr comment 12 --body "The retry now covers the deploy step."' },
    };
    entries = [
      user(2, 1, "[kim]\nPush the retry fix and answer Ana's review on #12."),
      requesting(3, "", [push]),
      decided(4, "allowed", "Push branch fix/retry-deploy"),
      resulting(
        5,
        push,
        "To github.com:acme/web.git\n * [new branch] fix/retry-deploy -> fix/retry-deploy",
      ),
      requesting(6, "", [comment]),
      decided(7, "denied", "Comment on pull request #12"),
      // As pi-durable writes a call its gate blocked: no output, the block as a diagnostic.
      resulting(8, comment, "", {
        isError: true,
        diagnostics: [
          {
            severity: "error",
            code: "blocked",
            message:
              "Tool call blocked: The person denied this, so it was not done. Do not try it again or ask about it until they send another message.",
          },
        ],
      }),
      assistant(
        9,
        1,
        "I pushed fix/retry-deploy. You denied the comment on #12, so it was not posted.",
      ),
    ];
  }
  if ((socket.data.id === "s-computer" || socket.data.id === "s-details") && conversationId === 1) {
    // The bot hands the person the browser's screen for a sign-in it cannot do, and says so.
    entries = [
      user(2, 1, "[kim]\nBook a table at Nopa for Friday."),
      requesting(3, "", [
        { id: "b1", name: "browser_take_over", arguments: { reason: "Sign in to OpenTable" } },
      ]),
      resulting(
        4,
        { id: "b1", name: "browser_take_over" },
        "Give the person this link to the browser's screen: https://agent.example/api/computer/",
      ),
      assistant(5, 1, "Sign in to OpenTable on the browser's screen, then tell me."),
    ];
  }
  if (socket.data.id === "s-notes" && conversationId === 1) {
    // What no person said: the time note the host adds for the model, and a report from a work item's worker.
    entries = [
      user(2, 1, "[kim]\nIs the disk fix in?"),
      {
        id: 3,
        conversationId: 1,
        kind: "pi.system",
        model: [
          { role: "system", content: "Current time: 2023-11-14T22:16Z.", timestamp: stamp(3) },
        ],
      },
      assistant(4, 1, "The worker is on it."),
      user(
        5,
        1,
        '[work item #12 "Free the runner\'s disk"] ready for review: https://github.com/acme/web/pull/35',
      ),
      assistant(6, 1, "Pull request #35 is ready for your review."),
      user(
        7,
        1,
        '[work item #5 "README lacks a usage line"] failed: git push failed: Push rejected because it was not a simple fast-forward.',
      ),
    ];
  }
  if (socket.data.id === "s-shot" && conversationId === 1) {
    // The sketch's main chat: a person's question, a failed tool, a relay to a worker, a teammate, then a proposal.
    entries = [
      user(2, 1, "[kim]\nWhy did the deploy job run out of disk, and can you get it fixed?"),
      requesting(3, "I'll start with what the runner had free when the export began.", [
        { id: "a1", name: "shell", arguments: { cmd: "gh run view 4127" } },
        { id: "a2", name: "read", arguments: { path: ".github/workflows/deploy.yml" } },
      ]),
      resulting(4, { id: "a1", name: "shell" }, "the run has expired", { isError: true }),
      resulting(5, { id: "a2", name: "read" }, "name: deploy"),
      assistant(
        6,
        1,
        "**What happened**\n\nThe sandbox image export needs about 9 GB. The runner starts with 14 GB free, and two earlier layers were still cached, so the export step in `deploy.yml` ran out of room.",
      ),
      requesting(7, "", [
        {
          id: "m1",
          name: "work_item_message",
          arguments: { id: "12", message: "Free the runner's disk" },
        },
      ]),
      resulting(8, { id: "m1", name: "work_item_message" }, "Queued."),
      user(9, 1, "[lena]\nI can take the review after lunch."),
      assistant(
        10,
        1,
        "The worker has the fix and has opened pull request #35. Issue #17 proposes one more change, and it needs your go-ahead.",
      ),
    ];
  }
  if (socket.data.id === "s-shot" && conversationId === 2) {
    entries = [
      user(2, 2, "Free space before the image export, then run the deploy again to confirm."),
      requesting(3, "I'll free space before the export, then run the deploy again.", [
        { id: "w1", name: "shell", arguments: { cmd: "df -h /var/lib/docker" } },
        { id: "w2", name: "edit", arguments: { path: ".github/workflows/deploy.yml" } },
        { id: "w3", name: "shell", arguments: { cmd: "gh workflow run deploy" } },
        { id: "w4", name: "shell", arguments: { cmd: "gh pr create" } },
      ]),
      resulting(4, { id: "w1", name: "shell" }, "overlay 72G 61G 11G 85%"),
      resulting(5, { id: "w2", name: "edit" }, "+9 -1"),
      resulting(6, { id: "w3", name: "shell" }, "the workflow is disabled on this branch", {
        isError: true,
      }),
      resulting(7, { id: "w4", name: "shell" }, "https://github.com/acme/web/pull/35"),
      assistant(
        8,
        2,
        "The export now starts with 25 GB free. The pull request is open and its checks pass.",
      ),
    ];
  }
  if (socket.data.id === "s-dupe" && conversationId === 1) {
    // The model chooses call ids, and may repeat one within an entry.
    entries = [
      user(2, 1, "Look twice"),
      requesting(3, "Reading both.", [
        { id: "same", name: "read", arguments: { path: "a.txt" } },
        { id: "same", name: "read", arguments: { path: "b.txt" } },
      ]),
    ];
  }
  if (socket.data.id === "s-laptop" && conversationId === 1) {
    // The bot checked the person's own sign-in on their laptop and the repository on the cloud computer (ADR 0003).
    const local = {
      id: "local",
      name: "laptop_bash",
      arguments: { machine: "ada-mbp", command: "gh auth status" },
    };
    const cloud = { id: "cloud", name: "bash", arguments: { command: "git status" } };
    entries = [
      user(2, 1, "Am I signed in to GitHub on my laptop?"),
      requesting(3, "Checking both.", [local, cloud]),
      resulting(4, local, "Logged in to github.com as ada"),
      resulting(5, cloud, "On branch main"),
      assistant(6, 1, "Yes: your laptop is signed in to GitHub as ada."),
    ];
  }
  if (socket.data.id === "s-group" && conversationId === 1) {
    // Two requests in a row, so the transcript draws one group: nine calls, more than it opens at once.
    const reads = (ids: string[]): Call[] =>
      ids.map((id) => ({ id, name: "read", arguments: { path: `${id}.txt` } }));
    const first = reads(["a", "b", "c"]);
    const second = reads(["d", "e", "f", "g", "h", "i"]);
    entries = [
      user(2, 1, "Check everything"),
      requesting(3, "Reading the tree.", first),
      ...first.map((call, index) => resulting(4 + index, call, `contents of ${call.id}`)),
      requesting(7, "Now the checks.", second),
      ...second.map((call, index) => resulting(8 + index, call, `contents of ${call.id}`)),
    ];
  }
  if (socket.data.id === "s-split" && conversationId === 1) {
    // The assistant's own words between two calls: each call is drawn at its own place.
    entries = [
      user(2, 1, "Check both files"),
      requesting(3, "Reading the first.", [
        { id: "one", name: "read", arguments: { path: "one.txt" } },
      ]),
      resulting(4, { id: "one", name: "read" }, "one is fine"),
      assistant(5, 1, "The first file is fine."),
      requesting(6, "", [{ id: "two", name: "read", arguments: { path: "two.txt" } }]),
      resulting(7, { id: "two", name: "read" }, "two is fine"),
    ];
  }
  // A turn that replied (src/reply.ts): the person reads the reply, while the bot's notes and the words it ended the
  // turn with fold away, and its steps stay as the turn's work.
  // s-reply-notes and s-reply-streaming: the same turn still running after its reply. Its next words are notes, which
  // stream nowhere; a second reply the model is writing streams as the bot's message.
  const replying = ["s-reply", "s-reply-notes", "s-reply-streaming"].includes(socket.data.id);
  if (replying && conversationId === 1) {
    entries = [
      user(2, 1, "Check the build"),
      requesting(3, "Let me look at the log first.", [
        { id: "log", name: "read", arguments: { path: "build.log" } },
      ]),
      resulting(4, { id: "log", name: "read" }, "Build passed.\n\nAll 12 suites green."),
      requesting(5, "The log says green; telling them.", [
        {
          id: "say",
          name: "reply",
          arguments: { message: "The build is green: all 12 suites pass." },
        },
      ]),
      {
        id: 6,
        conversationId,
        kind: "app.bot-post",
        data: {
          from: 1,
          name: "Main",
          picture: "🤖",
          text: "The build is green: all 12 suites pass.",
          at: stamp(6),
        },
      },
      resulting(7, { id: "say", name: "reply" }, "Sent."),
    ];
    const run = { taskId: 9, inputs: [2], turns: 2, first: 3 };
    if (socket.data.id === "s-reply") entries.push(assistant(8, 1, "Replied with the result."));
    if (socket.data.id === "s-reply-notes")
      docs["pi.live"] = {
        run,
        generation: { attempt: 1, message: message("Recording the result.") },
      };
    if (socket.data.id === "s-reply-streaming")
      docs["pi.live"] = {
        run,
        generation: {
          attempt: 1,
          message: {
            ...message("One more note to myself."),
            content: [
              { type: "text", text: "One more note to myself." },
              {
                type: "toolCall",
                id: "more",
                name: "reply",
                arguments: { message: "One more thing: the deploy" },
              },
            ],
          },
        },
      };
  }
  if (socket.data.id === "s-turn" && conversationId === 1) {
    // One turn, two replies, and a reply that cost something: the price belongs to the whole turn and waits folded
    // behind its footer, while the line above says only how long the turn took.
    entries = [
      user(2, 1, "Ship the release notes"),
      requesting(
        3,
        "Drafting them now.",
        [{ id: "log", name: "read", arguments: { path: "CHANGELOG.md" } }],
        spent,
      ),
      resulting(4, { id: "log", name: "read" }, "127 lines of changes."),
      assistant(5, 1, "The draft is ready for a read.", spent),
    ];
  }
  if (socket.data.id === "s-zone" && conversationId === 1) {
    // Three instants told by the zone of the viewer: one before the 2023 US clocks went back (PDT), one after (PST), one
    // just past midnight UTC of the day after.
    const at = (entry: { model: { timestamp: number }[] }, timestamp: number) => ({
      ...entry,
      model: [{ ...entry.model[0], timestamp }],
    });
    entries = [
      at(user(2, 1, "Before the change"), 1_699_128_000_000),
      at(assistant(3, 1, "After the change"), 1_700_000_100_000),
      at(user(4, 1, "Past midnight"), 1_700_007_000_000),
    ];
  }
  if (socket.data.id === "s-quote" && conversationId === 1) {
    // A person answers the agent's long reply by quoting it and quotes a teammate's message too; one request already
    // carries the marked excerpt a reply stores, as the Worker keeps it.
    entries = [
      user(2, 1, "[kim]\nWhy did the deploy job run out of room?"),
      assistant(
        3,
        1,
        "The image export needs about 9 GB, and the runner starts with 14 GB free, but two earlier layers were still cached, so the export step in deploy.yml ran out of room and the job failed with exit code 137.\nThe fix is a cleanup step before the export.",
      ),
      user(4, 1, "[lena]\nI can take the review after lunch."),
      user(
        5,
        1,
        "[kim]\n> Quoted from Agent: The image export needs about 9 GB, and the runner starts with 14 GB free, but two earlier layers were still cached, so the export step in deploy.yml ran out of room and the job failed with exit code…\n\nI'll add the cleanup step before the export.",
      ),
    ];
  }
  if (socket.data.id === "s-images" && conversationId === 1) {
    // A person's message that carries a picture, and a request queued behind a running turn that carries one.
    entries = [
      user(2, 1, [{ type: "text", text: "[kim]\nWhy does the chart end flat?" }, image()]),
      assistant(3, 1, "The last two days have no data, so the line ends flat."),
    ];
    docs["pi.live"] = { run: { taskId: 5, inputs: [2], turns: 0 } };
    docs["pi.inbox"] = {
      items: [
        {
          id: 7,
          mode: "followUp",
          content: [{ type: "text", text: "And this chart?" }, image()],
        },
        { id: 8, mode: "write", content: "context only" },
      ],
    };
  }
  if (socket.data.id === "s-queue" && conversationId === 1) {
    entries = [user(2, 1, "Run the work")];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 0 },
      generation: {
        attempt: 2,
        message: message("Thinking"),
        retry: { at: stamp(3), error: "rate limited" },
      },
    };
    docs["pi.inbox"] = {
      items: [
        { id: 7, mode: "followUp", content: "And tell me when #38 is ready.\n\nThanks" },
        { id: 8, mode: "steer", content: [{ type: "text", text: "Faster" }, { type: "image" }] },
        { id: 9, mode: "write", content: "context only" },
      ],
    };
  }
  // s-send stages one sent message: 1 queued behind a run, 2 started with no text yet, 3 streaming, 4 committed.
  if (socket.data.id === "s-send" && conversationId === 1 && sendStage > 0) {
    const run = { taskId: 5, inputs: [2], turns: 0 };
    if (sendStage === 1) {
      docs["pi.live"] = { run, generation: { attempt: 1, message: message("") } };
      docs["pi.inbox"] = { items: [{ id: 7, mode: "followUp", content: "Hello there" }] };
    } else {
      entries = [...entries, user(4, 1, "Hello there")];
      if (sendStage === 2)
        docs["pi.live"] = { run, generation: { attempt: 1, message: message("") } };
      if (sendStage === 3)
        docs["pi.live"] = { run, generation: { attempt: 1, message: message("Looking into it") } };
      if (sendStage === 4) entries = [...entries, assistant(5, 1, "Looking into it. All good.")];
    }
  }
  let before: number | undefined;
  if (socket.data.id === "s-silent" && conversationId === 1) {
    // A scheduled check that held its silence: its run's rows are the record, the run ends by tool with no chat
    // message, and the same words answering a person stay a message.
    const look = { id: "read", name: "work_items", arguments: {} };
    const quiet = { id: "quiet", name: "nothing_to_report", arguments: {} };
    entries = [
      user(2, 1, "Scheduled instruction due now: Check whether item c1 finished or failed"),
      requesting(3, "", [look]),
      resulting(4, look, "c1 is running its checks."),
      requesting(5, "", [quiet]),
      resulting(6, quiet, "The scheduled instruction is complete; the person is told nothing."),
      user(7, 1, "What did the last check say?"),
      assistant(8, 1, "Nothing to report."),
    ];
  }
  if (socket.data.id === "s-resume" && conversationId === 1) {
    if (socket.data.connection === 1) {
      entries = range(2, 3);
    } else if (socket.data.fromEntryId === 4) {
      // A reconnect whose two missed entries fit in Durable's watch window.
      entries = range(4, 5);
      before = 3;
    } else {
      entries = range(2, 5);
      docs["pi.live"] = {
        runFailure: { taskId: 5, reason: "faulted", detail: "No resume bound was sent" },
      };
    }
  }
  if (
    (socket.data.id === "s-history" || socket.data.id === "s-page-lost") &&
    conversationId === 1
  ) {
    entries = range(20, 21);
    before = 19;
  }
  if (socket.data.id === "s-deep-history" && conversationId === 1) {
    entries = range(124, 125);
    before = 123;
  }
  if (socket.data.id === "s-grouped-partial" && conversationId === 1) {
    entries =
      socket.data.connection === 1
        ? range(10, 11)
        : [
            user(20, 1, "Check everything"),
            requesting(21, "Inspecting first.", [
              { id: "c1", name: "read", arguments: { path: "x.ts" } },
            ]),
            resulting(22, { id: "c1", name: "read" }, "ok"),
            requesting(23, "Found the needle.", [
              { id: "c2", name: "read", arguments: { path: "y.ts" } },
            ]),
            resulting(24, { id: "c2", name: "read" }, "done"),
          ];
    before = socket.data.connection === 1 ? 9 : 19;
  }
  if (socket.data.id === "s-gap" && conversationId === 1) {
    entries = socket.data.connection === 1 ? range(2, 3) : range(20, 21);
    before = socket.data.connection === 1 ? undefined : 19;
  }
  // A worker's model as production names it: long enough to need the composer foot's ellipsis.
  if (socket.data.id === "s-shot" && conversationId === 2) {
    docs["pi.agent"] = {
      model: { provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash-1017" },
      thinkingLevel: "high",
    };
  }
  socket.data.entries.set(conversationId, entries.length);
  return {
    conversation: { id: conversationId },
    entries,
    ...(before === undefined ? {} : { before }),
    docs,
  };
};

export const transcripts: Feature = {
  open: [
    (request, { url }) => {
      if (url.pathname === "/test/stage" && request.method === "POST") {
        return request.json().then((body: { n: number }) => {
          sendStage = body.n;
          for (const socket of sockets)
            send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
          return json({ ok: true });
        });
      }
      return undefined;
    },
    (request, { url }) => {
      if (url.pathname === "/test/finish" && request.method === "POST") {
        for (const socket of sockets) {
          append(socket, 1, assistant(4, 1, "Work finished."));
          send(socket, {
            type: "conversation.ops",
            conversationId: 1,
            ops: [
              ["d", ["docs", "pi.live", "generation"]],
              ["d", ["docs", "pi.live", "run"]],
            ],
          });
        }
        return json({ ok: true });
      }
      return undefined;
    },
  ],
};
