// A person's answers to the cards the bots park at the approvals gate, and the rules they read and edit from the app
// (src/approvals.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import {
  APPROVAL_RULE_CONFIRMATION,
  approvalRuleConfirmation,
  changeRules,
  rulesSummary,
} from "../approval-rules.ts";
import { ApprovalRules, decideApproval } from "../approvals.ts";
import { answer, type CommandHandlers, refuse } from "./host.ts";

export const approvalCommands: Pick<CommandHandlers, "approval.decide" | "approval.rules"> = {
  "approval.decide": async (host, socket, command) => {
    // A person's answer to a parked call. A signal checks nothing about who sends it, so the session does: only a
    // verified person answers, and the commit that delivers it is the one that saves an Always allow rule.
    // The admin token is a service, not a person: only someone signed in (Access or a person's device token) answers.
    const connection = host.connection(socket);
    if (connection?.draftPrincipal === undefined || connection.identity === undefined)
      throw new Error("Sign in as a person to answer an approval");
    const by = connection.username || connection.identity;
    // Arm before the signal: the parked call can run as soon as it is stored.
    await host.arm({ ...host.harness.wake(), active: true });
    const result = await host.harness.commit(
      (tx) =>
        decideApproval(tx, {
          taskId: command.taskId as TaskId,
          decision: command.decision,
          by,
          ...(command.body === undefined ? {} : { body: command.body }),
          now: Date.now(),
        }),
      BACKGROUND_CONTEXT,
    );
    host.harness.resume();
    // A second answer, from another device or a retry, finds the first one: it landed, and the person is told so.
    if (result === "delivered" || result === "duplicate") {
      answer(host, socket, command);
      return;
    }
    refuse(
      host,
      socket,
      command,
      result,
      result === "invalid"
        ? "This card does not offer that answer."
        : "This request is no longer waiting: it expired, or the work moved on.",
    );
  },
  "approval.rules": async (host, socket, command) => {
    // The rules a person reads and edits from the app. Only a verified person changes them, and a change that lets
    // more run without asking waits for their confirmation, as the chat tool's call of it waits at the gate.
    const connection = host.connection(socket);
    if (connection?.draftPrincipal === undefined || connection.identity === undefined)
      throw new Error("Sign in as a person to read or change the approval rules");
    const { change } = command;
    if (approvalRuleConfirmation(change) !== undefined && command.confirmed !== true) {
      refuse(host, socket, command, "confirm", APPROVAL_RULE_CONFIRMATION);
      return;
    }
    const by = connection.username || connection.identity;
    const outcome = await host.harness.commit(async (tx) => {
      const state = await tx.doc(ApprovalRules);
      const refused = change === undefined ? undefined : changeRules(state, change, Date.now(), by);
      return { refused, rules: rulesSummary(state) };
    }, BACKGROUND_CONTEXT);
    if (outcome.refused !== undefined) {
      refuse(host, socket, command, "refused", outcome.refused);
      return;
    }
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      rules: outcome.rules,
    });
  },
};
