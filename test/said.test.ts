import { describe, expect, it } from "vitest";
import { BOT_POST_KIND, PERSON_INPUT_KIND } from "../src/protocol.ts";
import {
  entrySaid,
  lastResult,
  lastSaidBack,
  plainText,
  SAID_CHARACTERS,
  saidLine,
} from "../src/said.ts";

// A chat's row shows "one line of the last message" (Grok Bot's roster, docs/research/grok-bot-reference.md): the
// bot's own words, as a person reads them, never the Markdown that draws them.

const answer = (id: number, text: string, calls = false) => ({
  id,
  kind: "pi.assistant",
  model: [
    {
      role: "assistant",
      content: [
        ...(text === "" ? [] : [{ type: "text", text }]),
        ...(calls ? [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] : []),
      ],
    },
  ],
});

async function rowLine(entries: readonly Parameters<typeof entrySaid>[0][]): Promise<string> {
  const newest = entries.toReversed();
  return lastSaidBack(async () => newest.shift());
}

describe("the last thing a bot said, as its row reads it", () => {
  it.each([
    ["## Status\nAll green.", "Status All green."],
    ["**Done.** The deploy is _live_ now.", "Done. The deploy is live now."],
    ["See [the pull request](https://github.com/acme/app/pull/12).", "See the pull request."],
    ["![chart](https://x.example/c.png) Weekly signups", "chart Weekly signups"],
    ["- first\n- second\n1. third\n- [x] fourth", "first second third fourth"],
    ["> quoted words\n\nmine", "quoted words mine"],
    ["Run `fix_login.ts` with `--dry_run`", "Run fix_login.ts with --dry_run"],
    ["```ts\nconst a = 1;\n```\nThen ship.", "const a = 1; Then ship."],
    ["| Name | State |\n|---|---|\n| api | up |", "Name State api up"],
    // CommonMark reads stars between words as emphasis, and the chat draws them so: the row reads what it shows.
    ["Keep snake_case_names and 2*3*4 as they are", "Keep snake_case_names and 234 as they are"],
    ["~~old~~ new, \\*literal\\*", "old new, *literal*"],
    ["Above\n\n---\n\nBelow", "Above Below"],
    ["See [`deploy.ts`](https://example.com/deploy.ts).", "See deploy.ts."],
    ["**Run `make`** first", "Run make first"],
    ["Escaped \\`ticks\\` stay", "Escaped `ticks` stay"],
    ["See [the guide](https://example.com/API_(v2)/setup).", "See the guide."],
    ["```sh\nnpm run build > build.log\n```", "npm run build > build.log"],
    ["a | b\n---|---\n1 | 2", "a b 1 2"],
    ["Code keeps `**stars**` and `[a](b)`", "Code keeps **stars** and [a](b)"],
    ["| Step | State |\n|---|---|\n| 1. Restart | Ready |", "Step State 1. Restart Ready"],
    ["See [the build log](<logs/build log.txt>).", "See the build log."],
    ["See [the guide]( https://example.com/guide ).", "See the guide."],
    ["1. Verify:\n\n    ```sh\n    pnpm test\n    ```", "Verify: pnpm test"],
    // The chat draws HTML as the text it is: a placeholder stays, and so does a tag.
    ["Ship it &amp; tell <b>kim</b>", "Ship it & tell <b>kim</b>"],
    [
      "Replace <project-name> with your workspace name.",
      "Replace <project-name> with your workspace name.",
    ],
    // A character reference in prose reads as its character; in code, or escaped, it stays as written.
    ["Set `&amp;` in the XML file &amp; save.", "Set &amp; in the XML file & save."],
    ["```xml\n<a>&amp;</a>\n```", "<a>&amp;</a>"],
    ["Escaped \\&amp; stays", "Escaped &amp; stays"],
    // Strikethrough is between double tildes alone, as the chat draws it; a path's single tildes stay.
    [
      "Compare ~/logs/app.log~ with the current log.",
      "Compare ~/logs/app.log~ with the current log.",
    ],
    // The chat draws an image's caption as written, so the line does too.
    ["![**Build** passed](https://x.example/b.png)", "**Build** passed"],
    ["![Matches src/*/test/*.ts](https://x.example/b.png)", "Matches src/*/test/*.ts"],
    [
      "Mail <mailto:kim@acme.example> or <https://acme.example>",
      "Mail mailto:kim@acme.example or https://acme.example",
    ],
  ])("reads %j as %j", (markdown, plain) => {
    expect(plainText(markdown)).toBe(plain);
  });

  it("identifies the newest result when a bot repeats its answer", async () => {
    const entries = [answer(8, "Done"), answer(4, "Done")];
    expect(await lastResult(async () => entries.shift())).toEqual({ line: "Done", id: 8 });
  });

  it("is one line, cut with an ellipsis where a row could never show more", () => {
    const line = saidLine(`${"word ".repeat(100)}\n\nend`);
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThanOrEqual(SAID_CHARACTERS);
    expect(line.endsWith("…")).toBe(true);
    expect(saidLine("Short.")).toBe("Short.");
  });

  it("is a bot's answer or its post in a group, and never a person's message, a tool's result or a bare call", () => {
    expect(entrySaid(answer(3, "**Fixed** it."))).toBe("Fixed it.");
    expect(
      entrySaid({
        kind: BOT_POST_KIND,
        data: { from: 4, name: "Scout", picture: "🦊", text: "Found _three_ leads.", at: 1 },
      }),
    ).toBe("Found three leads.");
    expect(
      entrySaid({ kind: PERSON_INPUT_KIND, data: { author: "kim", text: "Fix it", images: [] } }),
    ).toBeUndefined();
    expect(
      entrySaid({ kind: "pi.user", model: [{ role: "user", content: "[kim]\nFix it" }] }),
    ).toBeUndefined();
    expect(
      entrySaid({
        kind: "pi.tool-result",
        model: [{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [] }],
      }),
    ).toBeUndefined();
    expect(entrySaid(answer(5, "", true))).toBeUndefined();
    expect(entrySaid(answer(6, "Reading first.", true))).toBe("Reading first.");
  });

  it("is the newest of a transcript's, past the work and the person's words after it", async () => {
    expect(
      await rowLine([
        answer(2, "Older words."),
        answer(3, "*Newest* words."),
        answer(4, "", true),
        { kind: "pi.tool-result", model: [{ role: "toolResult", content: [] }] },
        { kind: PERSON_INPUT_KIND, data: { author: "kim", text: "Thanks", images: [] } },
      ]),
    ).toBe("Newest words.");
    expect(await rowLine([])).toBe("");
  });

  it("is the bot's own chat's, read from the newest entry back as the Worker pages it, past a group's turn", async () => {
    const relay = {
      kind: "app.group-relay",
      data: {},
      model: [{ role: "user", content: "[group Ops · id 9 · hop 1] kim:\nGo" }],
    };
    const compaction = {
      kind: "pi.compaction",
      model: [{ role: "user", content: "<summary>\nx\n</summary>" }],
    };
    const legacy = {
      kind: "pi.user",
      model: [{ role: "user", content: "[group Ops · id 9 · hop 2] Scout:\nDone" }],
    };
    const entries = [
      { kind: PERSON_INPUT_KIND, data: { author: "kim", text: "Morning", images: [] } },
      answer(2, "Morning, kim."),
      relay,
      compaction,
      answer(4, "Posted in Ops."),
      legacy,
      answer(6, "Nothing to add."),
    ];
    expect(await rowLine(entries)).toBe("Morning, kim.");
    // History that begins inside a turn counts what it holds.
    expect(await rowLine([answer(1, "Earlier.")])).toBe("Earlier.");
  });
});
