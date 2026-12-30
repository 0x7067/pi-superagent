import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { gen, property } from "@anomaly/tear/pbt";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  configure,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
// @ts-expect-error Only the Tear host runs on Bun. The project targets Workers.
import { Database } from "bun:sqlite";
import {
  ApprovalRules,
  BACKGROUND_EXPIRY_MS,
  createApprovals,
  decideApproval,
  dismissApprovals,
  matches,
  parkedApprovals,
  ruleFromCard,
} from "../../src/approvals.ts";
import { parseApprovalCard } from "../../src/approval-protocol.ts";
import { addRule, emptyApprovalRules } from "../../src/approval-rules.ts";
import { authorize, issuePersonToken, personKeyId, type DeviceTokenEnv } from "../../src/auth.ts";
import { DeviceDirectory } from "../../src/devices.ts";

const person = "alice@example.com";
const start = 1800000000000;

// Run the property once as a script, outside the model host's trial loop.
if (import.meta.main) {
  property(gen.int({ min: 1, max: 100 }), gen.bool(), (id, limited) => {
    const target = "#" + id;
    const card = parseApprovalCard({
      kind: "message",
      title: "Post",
      action: "post",
      tool: "connector",
      inputs: [],
      offerAlways: true,
      ...(limited ? { target } : {}),
    });
    if (!card) throw Error("missing card");
    const state = emptyApprovalRules();
    const rule = { ...ruleFromCard(card), at: start };
    addRule(state, rule);
    addRule(state, rule);
    const [saved] = state.rules;
    if (state.rules.length !== 1) throw Error("duplicate rule");
    const call = { name: "connector", arguments: { text: "hello" } };
    const operation = { ...card, target };
    if (
      !matches(saved, call, operation) ||
      matches(saved, call, { ...operation, target: target + "0" }) === limited ||
      matches(saved, call, { ...operation, action: "edit" }) ||
      matches(saved, { ...call, name: "other" }, operation) ||
      matches({ ...saved, contains: "bye" }, call, operation)
    )
      throw Error("scope changed");
  }).check({ seed: 421, maxRuns: 300 });
}

async function openGate() {
  const clock = { now: start };
  const effects: string[] = [];
  const tool: ToolRegistration = {
    name: "bash",
    description: "Record a command",
    parameters: obj({ command: str() }),
    replay: "unsafe",
    execute: async (args) => {
      effects.push((args as { command: string }).command);
      return { output: [{ type: "text", text: "done" }] };
    },
  };
  const faux = fauxProvider();
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: 'gh pr comment 12 --body "Thanks"' })],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const extensions = [
    defineExtension({ name: "commands", tools: [tool] }),
    createApprovals({ person: async () => undefined }).extension,
  ];
  for (const extension of extensions) registry.install(extension);
  const waiters: (() => void)[] = [];
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      now: () => clock.now,
      onWake: (wake) => {
        if (!wake.active) for (const resolve of waiters.splice(0)) resolve();
      },
    },
    context,
  );
  const root = await harness.root(context, {
    init: (tx, id) =>
      configure(tx, id, {
        model: { provider: "faux", modelId: "faux-1" },
        extensions,
        tools: [tool],
      }),
  });
  await root.submit({ type: "input", content: "comment", requestId: "one" }, context);
  const quiet = () =>
    new Promise<void>((resolve) => {
      if (harness.wake().active) waiters.push(resolve);
      else resolve();
    });
  await quiet();
  const pending = () => harness.commit((tx) => parkedApprovals(tx, root.id), context);
  const [first] = await pending();
  if (!first) throw Error("no approval parked");
  return {
    quiet,
    clock,
    harness,
    root,
    pending,
    taskId: first.taskId,
    effects,
    delivered: [] as string[],
  };
}
type DecisionAction = { op: "allow" | "always" | "deny" | "dismiss" | "expire" };
const gate = host({
  open: openGate,
  async act(app: Awaited<ReturnType<typeof openGate>>, { op }: DecisionAction) {
    const { harness, root, clock, taskId } = app;
    if (op === "expire") {
      clock.now = start + BACKGROUND_EXPIRY_MS + 1;
      harness.resume();
    } else if (op === "dismiss") {
      if (await dismissApprovals(harness, root.id, person, context)) app.delivered.push(op);
    } else if (
      (await harness.commit(
        (tx) => decideApproval(tx, { taskId, decision: op, by: person, now: clock.now }),
        context,
      )) === "delivered"
    )
      app.delivered.push(op);
    return null;
  },
  async observe(app) {
    await app.quiet();
    return {
      pending: (await app.pending()).length,
      effects: app.effects.length,
      delivered: [...app.delivered],
      rules: await app.harness.commit(
        async (tx) => (await tx.doc(ApprovalRules)).rules.length,
        context,
      ),
    };
  },
  close: async (app) => {
    await app.harness.close(context);
  },
});
export const approvals = test<
  DecisionAction,
  { acted: boolean; closedCount?: number },
  { gate: typeof gate }
>({
  id: "approval",
  hosts: { gate },
  concurrency: 3,
  maxSteps: 5,
  state: () => ({ acted: false }),
  choices: () =>
    (["allow", "allow", "always", "deny", "dismiss", "expire"] as const).map((op) =>
      choice({ op }),
    ),
  act(w, a) {
    const before = w.snapshots.gate;
    if (before.pending === 0) w.state.closedCount = before.delivered.length;
    w.state.acted = true;
    w.hosts.gate.send(a);
  },
  check(w) {
    const { pending, effects, delivered, rules } = w.snapshots.gate;
    assert(delivered.length <= 1, "single-decision", "multiple deliveries");
    if (w.state.closedCount !== undefined)
      expect(delivered.length, "closed-stays-closed").toEqual(w.state.closedCount);
    const winner = delivered[0];
    expect(effects, "executions").toEqual(Number(winner === "allow" || winner === "always"));
    expect(rules, "saved").toEqual(Number(winner === "always"));
    expect(pending, "queue").toEqual(w.state.acted ? 0 : 1);
  },
});

// Adapt the Cloudflare SQL cursor and RPC transport to local SQLite.
async function openDevice() {
  const db = new Database(":memory:");
  const directory = new DeviceDirectory({
    exec(query: string, ...values: unknown[]) {
      const rows = db.query(query).all(...values);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage);
  const rpc = {
    recordDevice: directory.record.bind(directory),
    admitDevice: directory.admit.bind(directory),
  };
  const env: DeviceTokenEnv = {
    PERSON_TOKEN_SECRET: "local-test-key",
    SESSION_INDEX: { getByName: () => rpc } as unknown as DeviceTokenEnv["SESSION_INDEX"],
  };
  const key = await personKeyId(env.PERSON_TOKEN_SECRET);
  const { token, id, expiresAt } = await issuePersonToken(env, person, start / 1000);
  const expiry = expiresAt * 1000;
  const authenticate = async (now: number, secret = env.PERSON_TOKEN_SECRET) =>
    (
      await authorize(
        new Request("https://example.test", { headers: { Authorization: "Bearer " + token } }),
        { ...env, PERSON_TOKEN_SECRET: secret },
        { now },
      )
    ).ok;
  return { db, directory, key, id, authenticate, expiry, now: expiry - 1001, revoked: false };
}
type DeviceAction = { op: "validate" | "revoke" | "advance" | "other-key" };
const device = host({
  open: openDevice,
  async act(app: Awaited<ReturnType<typeof openDevice>>, { op }: DeviceAction) {
    if (op === "advance") app.now += app.now < app.expiry - 1 ? 1000 : 1;
    if (op === "revoke") {
      app.directory.revoke(person, app.id, app.now, { key: app.key });
      app.revoked = true;
    }
    if (op === "other-key") return !(await app.authenticate(app.now, "different-deployment"));
    if (op === "validate") {
      const validAtStart = !app.revoked && app.now < app.expiry;
      const ok = await app.authenticate(app.now);
      // A concurrent revocation can linearize on either side of this read.
      return ok === validAtStart || (validAtStart && app.revoked);
    }
    return true;
  },
  async observe(app) {
    return { ok: await app.authenticate(app.now), valid: !app.revoked && app.now < app.expiry };
  },
  close(app) {
    app.db.close();
  },
});
export const devices = test<DeviceAction, undefined, { device: typeof device }>({
  id: "device",
  hosts: { device },
  concurrency: 3,
  maxSteps: 6,
  choices: () =>
    (["validate", "validate", "advance", "revoke", "other-key"] as const).map((op) =>
      choice({ op }),
    ),
  act(w, a) {
    w.hosts.device.send(a);
  },
  reply(_w, _sent, result) {
    expect(result, "validation").toEqual(true);
  },
  check(w) {
    expect(w.snapshots.device.ok, "device-state").toEqual(w.snapshots.device.valid);
  },
});
