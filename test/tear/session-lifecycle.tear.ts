import { crashable, wroteAssistant } from "../crash.ts";
import { assert, choice, test, host, type Choice } from "@anomaly/tear/mbt";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  LiveDoc,
  type Conversation,
  type ConversationId,
} from "@earendil-works/pi-durable";
declare const Bun: {
  plugin(spec: {
    name: string;
    setup(builder: { module(name: string, load: () => unknown): void }): void;
  }): void;
};
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { drain } from "../drain.ts";

// Bun lacks the Workers RPC transport. No extension RPC is made in these trials.
Bun.plugin({
  name: "workers-rpc",
  setup(builder) {
    builder.module("cloudflare:workers", () => ({
      loader: "object",
      exports: { RpcTarget: class {} },
    }));
  },
});
const { createAgent } = await import("../../src/chat.ts");
const { forkFromApp } = await import("../../src/fork.ts");
const { admitPrompt } = await import("../../src/prompt-identity.ts");
const { Subagents, SandboxAssignment } = await import("../../src/subagents.ts");
const { sayOnce } = await import("../../src/supervisor.ts");
const { stopChatTurn } = await import("../../src/session/stop.ts");
const { createChat, PersonChat, applyChatChange } = await import("../../src/person-chat.ts");

const maxSteps = 6;
async function open() {
  // Inject a storage failure only when the model answer is about to commit.
  let armed = false;
  const db = await openNodeSqliteStorage(":memory:");
  const crash = crashable(
    db,
    Array.from({ length: maxSteps }, () => (writes) => armed && wroteAssistant(writes)),
  );
  const { storage } = crash;
  const faux = fauxProvider();
  let target: ConversationId;
  const respond: FauxResponseStep = ({ messages }) => {
    const last = messages.findLast((m) => String(m.role) !== "system");
    const text = last?.role === "user" ? JSON.stringify(last.content) : "";
    for (const action of ["close", "delete"])
      if (text.includes(action + " chat " + target))
        return fauxAssistantMessage(
          [fauxToolCall("conversation_manage", { conversationId: target, action })],
          { stopReason: "toolUse" },
        );
    if (text.includes("timeout-job"))
      return fauxAssistantMessage(
        [fauxToolCall("subagent_spawn", { task: "worker-timeout", label: "timeout" })],
        { stopReason: "toolUse" },
      );
    if (text.includes("worker-timeout"))
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "deadline exceeded" });
    if (text.includes("delegate-job"))
      return fauxAssistantMessage(
        [fauxToolCall("subagent_spawn", { task: "worker-job", label: "worker" })],
        { stopReason: "toolUse" },
      );
    if (text.includes("relay-job"))
      return fauxAssistantMessage(
        [fauxToolCall("message_bot", { to: target, message: "delivery" })],
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage("finished");
  };
  faux.setResponses(Array.from({ length: 160 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: "faux", modelId: "faux-1" };
  let harness!: Harness;
  // Collect lifecycle requests until the next idle reopen, as required by SQLite removal.
  const pending = new Set<ConversationId>();
  const agent = createAgent({
    conversations: {
      queueDeletion: async (id) => {
        pending.add(id);
      },
    },
    mainModel: model,
    workerModel: model,
    harness: () => harness,
    maxSubagents: 1,
  });
  const reopen = async () => {
    harness = await Harness.open(
      storage,
      {
        ...agent.options,
        models,
        settings: { ...agent.options.settings, retry: { enabled: false } },
      },
      ctx,
    );
    return harness;
  };
  await reopen();
  const root = await harness.root(ctx);
  target = await harness.commit(async (tx) => (await createChat(tx)).id, ctx);
  const seed = await (await root.submit({ type: "input", content: "original" }, ctx)).wait(ctx);
  if (seed.type !== "input" || seed.status !== "done") throw new Error("seed failed");
  return {
    crash,
    arm: () => {
      armed = true;
    },
    recover: () => {
      armed = false;
      crash.revive();
    },
    restarts: 0,
    reopen,
    db,
    pending,
    deleted: false,
    requests: 0,
    harness,
    root,
    target,
    entryId: seed.answer,
    forks: new Set<ConversationId>(),
    restart: false,
  };
}
type App = Awaited<ReturnType<typeof open>>;
// This order is part of the pinned replay in test:tear.
const actions = [
  "timeout",
  "message",
  "spawn",
  "stop",
  "fork",
  "archive",
  "handoff",
  "wake",
  "restart",
  "close",
  "delete",
] as const;
type Action = (typeof actions)[number];
async function act(app: App, action: Action) {
  const { harness, root, target, entryId } = app;
  switch (action) {
    case "delete":
    case "close":
      await admitPrompt(
        harness,
        root,
        { content: "[kim]\n" + action + " chat " + target, requestId: "manage-" + app.requests++ },
        "kim",
        ctx,
      );
      break;
    case "restart":
      app.restart = true;
      break;
    case "wake":
      await sayOnce(harness, root, "notification", "supervisor:1", ctx);
      break;
    case "archive":
      if (!app.deleted)
        await harness.commit(
          async (tx) =>
            applyChatChange(
              await tx.doc(PersonChat, target),
              { kind: "archive", archived: true },
              1,
            ),
          ctx,
        );
      break;
    case "fork":
      app.forks.add(
        (
          await forkFromApp(
            harness,
            {
              conversationId: root.id,
              entryId,
              direction: "alternate",
              by: "Kim",
              requestId: "same",
            },
            ctx,
          )
        ).conversationId,
      );
      break;
    case "stop": {
      await root.submit({ type: "input", content: "interrupt", whenBusy: "followUp" }, ctx);
      const run = (await harness.snapshot(LiveDoc, root.id, ctx))?.run;
      if (run)
        try {
          await stopChatTurn(harness, root.id, run.taskId);
        } catch (error) {
          if (!(error instanceof Error && error.message === "That turn has already ended."))
            throw error;
        }
      break;
    }
    default:
      await root.submit(
        {
          type: "input",
          content:
            action === "timeout"
              ? "timeout-job"
              : action === "spawn"
                ? "delegate-job"
                : action === "handoff"
                  ? "relay-job"
                  : "incoming",
          whenBusy: "followUp",
        },
        ctx,
      );
  }
}
async function texts(conversation: Conversation) {
  return (await conversation.entries({}, 200, undefined, ctx)).items
    .flatMap((e) => e.model ?? [])
    .filter((m) => m.role === "user")
    .map((m) => JSON.stringify(m.content));
}
async function observe({ harness, root, forks, entryId, target, restarts, deleted }: App) {
  const inputs = await texts(root);
  const children = Object.values((await harness.snapshot(Subagents, root.id, ctx))?.agents ?? {});
  const branches = await Promise.all(
    [...forks].map(async (id) => ({
      parent: (await harness.commit((tx) => tx.conversation(id), ctx))?.parent,
      inputs: await texts((await harness.conversation(id, ctx))!),
    })),
  );
  return {
    inputs,
    restarts,
    branches,
    entryId,
    root: root.id,
    children: children.map(({ id, state }) => ({ id, state })),
    idle: !(await harness.snapshot(LiveDoc, root.id, ctx))?.run,
    exists: !!(await harness.conversation(target, ctx)),
    deleted,
    archived:
      deleted ||
      (await harness.snapshot(SandboxAssignment, target, ctx))?.historical === true ||
      (await harness.snapshot(PersonChat, target, ctx))?.archived === true,
    deliveries: deleted ? 0 : (await texts((await harness.conversation(target, ctx))!)).length,
  };
}
async function resume(app: App) {
  app.harness = await app.reopen();
  app.root = await app.harness.root(ctx);
  app.harness.resume();
}
const session = host<App, Action, void, Awaited<ReturnType<typeof observe>>>({
  open: () => open(),
  act,
  observe,
  async settle(app) {
    await drain(app.harness);
    if (app.pending.size) {
      await app.harness.close(ctx);
      const removed = await app.db.removeConversationsBeforeOpen([...app.pending], "exact");
      assert(removed.deleted.includes(app.target), "delete-target", "queued chat retained");
      app.deleted = true;
      app.pending.clear();
      await resume(app);
      await drain(app.harness);
    }
    if (app.restart) {
      app.arm();
      await app.root.submit(
        { type: "input", content: "recover-me", requestId: "recover-" + app.restarts++ },
        ctx,
      );
      await app.crash.died();
      await app.harness.close(ctx).catch(() => undefined);
      app.recover();
      await resume(app);
      app.restart = false;
      // Recovery can leave an interrupted run’s follow-ups queued until the next user input.
      await drain(app.harness);
      await app.root.submit({ type: "input", content: "continue" }, ctx);
      await drain(app.harness);
    }
  },
  close: async (app) => {
    await app.harness.close(ctx);
    await app.db.close(ctx);
  },
});
export default test<Action, { archived?: number }, { session: typeof session }>({
  id: "session-lifecycle",
  maxSteps,
  concurrency: 3,
  hosts: { session },
  state: () => ({}),
  choices(): Choice<Action>[] {
    return actions.map((op) => choice<Action>(op));
  },
  act(w, a) {
    if (w.snapshots.session.archived) w.state.archived = w.snapshots.session.deliveries;
    w.hosts.session.send(a);
  },
  check(w) {
    const s = w.snapshots.session;
    assert(
      s.inputs.filter((t) => t.includes("recover-me")).length === s.restarts,
      "recovery",
      "lost or repeated recovery input",
    );
    assert(s.idle, "idle", "turn stranded");
    assert(
      s.inputs.some((t) => t.includes("original")) &&
        !s.inputs.some((t) => t.includes("alternate")),
      "parent",
      "parent changed",
    );
    assert(
      s.inputs.filter((t) => t.includes("notification")).length <= 1,
      "wake",
      "duplicate notice",
    );
    assert(s.branches.length <= 1, "receipt", "same request forked twice");
    for (const b of s.branches)
      assert(
        b.parent?.conversationId === s.root &&
          b.parent.at === s.entryId &&
          b.inputs.length === 2 &&
          b.inputs[1]!.includes("original") &&
          b.inputs[0]!.includes("alternate"),
        "prefix",
        "incorrect fork ancestry or input history",
      );
    for (const child of s.children) {
      assert(child.state !== "queued" && child.state !== "running", "orphan", child.id);
      assert(
        s.inputs.filter((t) => t.includes("[subagent " + child.id + " ·")).length ===
          (child.state === "stopped" ? 0 : 1),
        "completion",
        child.id,
      );
    }
    assert(!s.deleted || !s.exists, "deletion", "chat revived");
    if (!s.deleted && w.state.archived !== undefined)
      assert(w.state.archived === s.deliveries, "archive", "archived bot woke");
  },
});
