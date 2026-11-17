import { describe, expect, it } from "vitest";
import {
  admissionRules,
  admissionWindow,
  validateAdmission,
  type AdmissionCandidate,
  type AdmissionDecision,
} from "../src/admission.ts";
import { parseConfig } from "../src/github/config.ts";

const config = () =>
  parseConfig(
    `repo: a/b\nmention: '@bot'\nallow: [alice]\nrules:\n  - id: copy\n    instruction: Fix settled internal copy defects.\n  - id: stop\n    action: ignore\n    instruction: Ignore work awaiting product design.\n  - id: old\n    enabled: false\n    instruction: Historical rule.\n`,
  );
const candidate = (): AdmissionCandidate => ({
  id: "github:comment:3",
  repo: "a/b",
  baseBranch: "main",
  source: {
    kind: "github",
    issue: 1,
    commentId: 3,
    author: "alice",
    title: "Copy",
    text: "Yes, use Save.",
    labels: [],
  },
  rules: admissionRules(config().rules),
  observe: false,
  created: 0,
  loaded: true,
  messages: [
    {
      id: "issue:1",
      author: "bob",
      text: "In this project's internal settings, the button says Save changes.",
    },
    { id: "comment:2", author: "bob", text: "Replace that label with Save." },
    { id: "comment:3", author: "alice", text: "Yes, use Save." },
  ],
});
const decision = (): AdmissionDecision => ({
  decision: "accept",
  reason: "The agreement confirms the earlier concrete label replacement in this project.",
  direction: {
    implementation_requested: true,
    target_basis: "specified",
    requires_design_decision: false,
    evidence: [
      { message_id: "comment:2", quote: "Replace that label with Save." },
      { message_id: "comment:3", quote: "Yes, use Save." },
    ],
  },
  rule_assessments: [
    { rule_id: "copy", matched: true, reason: "A specific internal copy replacement." },
    { rule_id: "stop", matched: false, reason: "Nobody asked to wait for product design." },
  ],
  intent_evidence: {
    project: { message_id: "issue:1", quote: "this project's internal settings" },
    implementation: { message_id: "comment:2", quote: "Replace that label with Save." },
    target: { message_id: "comment:3", quote: "use Save" },
  },
  scope: "Change only the internal settings button label to Save.",
  title: "Shorten settings button label",
  worktree_name: "settings-save-label",
  acknowledgement: "On it: changing the settings button label to Save.",
});

describe("admission evidence and written rules", () => {
  it("accepts context supplied by different participants and independent quoted facts", () => {
    expect(() => validateAdmission(candidate(), decision())).not.toThrow();
    expect(admissionRules(config().rules).map((rule) => rule.id)).toEqual(["copy", "stop"]);
  });
  it.each(["unknown", "old", "copy"])("rejects an extra assessment for %s", (id) => {
    const value = decision();
    value.rule_assessments.push({ rule_id: id, matched: false, reason: "Not applicable" });
    expect(() => validateAdmission(candidate(), value)).toThrow("every enabled rule exactly once");
  });
  it("requires negative judgments and conflicting matches to stay out of acceptance", () => {
    const value = decision();
    value.rule_assessments[1]!.matched = true;
    expect(() => validateAdmission(candidate(), value)).toThrow("no matching ignore rule");
  });
  it.each(["project", "implementation", "target"] as const)(
    "rejects invented %s evidence",
    (fact) => {
      const value = decision();
      value.intent_evidence![fact].quote = "Not actually said";
      expect(() => validateAdmission(candidate(), value)).toThrow("three independent facts");
    },
  );
  it("does not treat a located component as settled design", () => {
    const value = decision();
    value.direction.target_basis = "unspecified";
    value.direction.requires_design_decision = true;
    expect(() => validateAdmission(candidate(), value)).toThrow("settled target");
  });
  it("requires thread context to be loaded before accepting a short agreement", () => {
    const source = candidate();
    delete source.loaded;
    expect(() => validateAdmission(source, decision())).toThrow("Load the candidate");
  });
  it("records an attempted image failure as unavailable, separately from rule matches", () => {
    const source = candidate();
    source.imageReads = ["issue:1/image/1"];
    source.imageErrors = { "issue:1/image/1": "403 permission denied" };
    const value = decision();
    value.decision = "ignore";
    expect(() => validateAdmission(source, value)).toThrow("unavailable");
    value.decision = "unavailable";
    value.reason = "403 permission denied";
    expect(() => validateAdmission(source, value)).not.toThrow();
  });
  it("allows an explicit matched silent rule to replace the acknowledgement", () => {
    const value = decision();
    delete value.acknowledgement;
    expect(() => validateAdmission(candidate(), value)).toThrow("acknowledgement");
    value.silent_rule = "copy";
    expect(() => validateAdmission(candidate(), value)).not.toThrow();
  });
  it("keeps first-five and trigger-neighbour context with expandable stubs", () => {
    const source = candidate();
    source.source = {
      kind: "slack",
      channel: "C1",
      ts: "12",
      threadTs: "1",
      author: "alice",
      text: "yes",
    };
    source.messages = Array.from({ length: 25 }, (_, n) => ({
      id: String(n + 1),
      author: "alice",
      text: "x".repeat(2200),
    }));
    const window = admissionWindow(source)
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(window[0]).toMatchObject({ chars: 2200, text: "x".repeat(2000) });
    expect(window[5]).toMatchObject({ stub: true });
    expect(window[11]).toHaveProperty("text");
    expect(window[20]).toMatchObject({ stub: true });
  });
  it("keeps legacy label conditions and rejects ambiguous ids or missing actions", () => {
    expect(admissionRules([{ label: "ok", action: "work" }])[0]).toMatchObject({
      id: "ok",
      label: "ok",
      action: "work",
    });
    expect(() =>
      parseConfig("repo: a/b\nmention: '@bot'\nallow: [a]\nrules: [{label: ok}]\n"),
    ).toThrow();
    expect(() =>
      parseConfig(
        "repo: a/b\nmention: '@bot'\nallow: [a]\nrules: [{id: x, instruction: one}, {id: x, instruction: two}]\n",
      ),
    ).toThrow("unique");
  });
});
