import { timingSafeEqual } from "node:crypto";
import strict from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { boundedBytes, boundedText } from "../../src/bounded-body.ts";
import { addNote, MAX_BOT_NOTES, MAX_SHARED_NOTES, type MemoryNote } from "../../src/memory.ts";
import { assert as invariant, choice, host, test } from "@anomaly/tear/mbt";
import { BACKGROUND_CONTEXT as appContext } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { Apps, migratedApps, readApps, signersOf } from "../../src/apps.ts";
import { signatureFor } from "../../src/connectors.ts";
import { secretBox, SecretUnreadable } from "../../src/secrets.ts";
import { createTrigger, deleteTrigger, deliverWebhook } from "../../src/triggers.ts";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { assignComputer, ComputerControls, inheritComputer } from "../../src/computer.ts";
import { restoreComputer } from "../../src/computer-restore.ts";
import { sdkMcpPort } from "../../src/mcp.ts";
import { SandboxExecutionEnv } from "../../src/sandbox/env.ts";
import { saveSkillTool, skillPath, skillsExtension } from "../../src/skills.ts";
import { SandboxAssignment } from "../../src/subagents.ts";
import { computerId } from "../../src/workspaces.ts";
import { MemorySandboxes } from "../memory-sandbox.ts";
// Workers exposes this extension on SubtleCrypto. Bun provides it through node:crypto.
if (!crypto.subtle.timingSafeEqual) Object.assign(crypto.subtle, { timingSafeEqual });

// Bun runs the properties directly. The Tear model runner imports the named models below.
if (process.env.NODE_ENV === "test") {
  const { propTest } = await import("@anomaly/tear/pbt/bun");
  propTest(
    "body byte cap",
    { maxRuns: 300 },
    property(
      gen.string({ maxLength: 32 }),
      gen.array(gen.int({ min: 0, max: 8 }), { maxLength: 32 }),
      gen.bool(),
      async (suffix, widths, brokenCancel) => {
        const text = "é🙂" + suffix;
        const bytes = new TextEncoder().encode(text);
        const chunks = [bytes.slice(0, 1), new Uint8Array()];
        let start = 1;
        for (const width of widths) {
          chunks.push(bytes.slice(start, start + width));
          start += width;
        }
        chunks.push(bytes.slice(start));
        function response() {
          let i = 0;
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (i < chunks.length) controller.enqueue(chunks[i++]);
                  else controller.close();
                },
                cancel() {
                  if (brokenCancel) throw new Error("upstream closed");
                },
              },
              { highWaterMark: 0 },
            ),
          );
        }
        strict.deepEqual(await boundedBytes(response(), bytes.length), bytes);
        strict.equal(await boundedText(response(), bytes.length + 1), text);
        strict.equal(await boundedBytes(response(), bytes.length - 1), undefined);
        strict.equal(await boundedText(response(), 0), undefined);
      },
    ).example(["", [], true]),
  );
  propTest(
    "memory capacity",
    { maxRuns: 300 },
    property(
      gen.constantFrom(MAX_SHARED_NOTES, MAX_BOT_NOTES),
      gen.array(gen.bool(), { maxLength: 32 }),
      (limit, logs) => {
        const notes = Array.from({ length: limit }, (_, i): MemoryNote => ({
          id: String(i),
          kind: logs[i] ? "log" : "rule",
          text: "saved",
          at: i,
        }));
        const before = notes.slice();
        strict.equal(addNote({ notes }, notes[0], limit), "already");
        strict.deepEqual(notes, before);
        const next: MemoryNote = { id: "new", kind: "fact", text: "new", at: limit };
        const oldest = before.find((note) => note.kind === "log");
        strict.equal(addNote({ notes }, next, limit), oldest ? "saved" : "full");
        strict.deepEqual(
          notes,
          oldest ? [...before.filter((note) => note !== oldest), next] : before,
        );
      },
    ),
  );
}

// Webhook subscriptions and outbound app credentials are independent workspace records.
const endpoint = new URL("https://api.example.com/events");
async function openIngress() {
  const storage = new MemoryStorage();
  const harness = await Harness.open(
    storage,
    { registry: createRegistry(), models: createModels() },
    appContext,
  );
  const root = await harness.root(appContext);
  const { trigger, key } = await createTrigger(
    harness,
    { conversationId: root.id, instruction: "Review the event", by: "owner" },
    async (id) => id === root.id,
    appContext,
  );
  const box = secretBox("test-key", "one");
  const secret = await box.seal("connector:con_api", "workspace-one");
  const apps = migratedApps(
    [
      {
        id: "con_api",
        kind: "http",
        label: "API",
        hosts: [endpoint.hostname],
        header: "Authorization",
        prefix: "Bearer ",
        secret,
        by: "owner",
        at: 1,
      },
    ],
    [],
  );
  return { storage, harness, trigger, key, box, apps };
}
type IngressAction =
  | { op: "connect" | "disconnect" | "delete" | "sign" }
  | { op: "deliver"; id: string; body: string };
const ingress = host<
  Awaited<ReturnType<typeof openIngress>>,
  IngressAction,
  string,
  { valid: boolean; submissions: number }
>({
  open: openIngress,
  async act({ harness, trigger, key, box, apps }, action) {
    if (action.op === "delete")
      return (await deleteTrigger(harness, trigger.id, appContext)) ? "deleted" : "absent";
    if (action.op === "deliver") {
      const outcome = await deliverWebhook(
        harness,
        {
          triggerId: trigger.id,
          key,
          event: { source: "webhook", deliveryId: action.id, body: action.body },
        },
        () => undefined,
        appContext,
      );
      return outcome.kind === "accepted" ? (outcome.duplicate ? "retry" : "new") : outcome.kind;
    }
    if (action.op === "sign") {
      const installed = await readApps(harness, appContext);
      const signed = await signatureFor(signersOf(installed, []), { box }, endpoint);
      return signed.headers.length === installed.length ? "ok" : "invalid";
    }
    await harness.commit(async (tx) => {
      (await tx.doc(Apps)).apps = action.op === "connect" ? structuredClone(apps) : [];
    }, appContext);
    return "ok";
  },
  async observe({ storage, harness, box }) {
    const submissions = (await storage.scanSubmissions({}, 3, undefined, appContext)).items.length;
    const installed = await readApps(harness, appContext);
    const signers = signersOf(installed, []);
    const { headers } = await signatureFor(signers, { box }, endpoint);
    const valid =
      installed.length === 0
        ? headers.length === 0
        : headers.length === 1 && headers[0]?.value === "Bearer workspace-one";
    if (signers.length) {
      try {
        await signatureFor(signers, { box: secretBox("test-key", "two") }, endpoint);
        return { valid: false, submissions };
      } catch (error) {
        if (!(error instanceof SecretUnreadable)) throw error;
      }
    }
    return { valid, submissions };
  },
  close: ({ harness }) => harness.close(appContext),
});
export const ingressTest = test<
  IngressAction,
  { seen: string[]; deletedAt: number },
  { ingress: typeof ingress }
>({
  id: "workspace-ingress",
  maxSteps: 12,
  concurrency: 3,
  hosts: { ingress },
  state: () => ({ seen: [], deletedAt: -1 }),
  choices: () => [
    choice<IngressAction>({ op: "connect" }, 2),
    choice<IngressAction>({ op: "disconnect" }),
    choice<IngressAction>({ op: "sign" }),
    choice<IngressAction>({ op: "delete" }),
    choice<IngressAction>({ op: "deliver", id: "1", body: "first" }, 2),
    choice<IngressAction>({ op: "deliver", id: "1", body: "retry" }, 2),
    choice<IngressAction>({ op: "deliver", id: "2", body: "second" }, 2),
  ],
  act(w, a) {
    if (a.op === "delete" && w.state.deletedAt < 0) w.state.deletedAt = w.step;
    w.hosts.ingress.send(a);
  },
  reply(w, sent, result) {
    if (sent.action.op === "deliver") {
      if (w.state.deletedAt >= 0 && w.state.deletedAt < sent.step)
        invariant(result === "unknown", "deleted-trigger");
      if (w.state.deletedAt < 0) invariant(result === "new" || result === "retry", "live-trigger");
      if (result === "new") {
        invariant(!w.state.seen.includes(sent.action.id), "delivery-once");
        w.state.seen.push(sent.action.id);
      }
    }
    invariant(result !== "invalid", "signature-count");
  },
  check(w) {
    invariant(
      w.snapshots.ingress.submissions === w.state.seen.length,
      "one-submission-per-delivery",
    );
    invariant(w.snapshots.ingress.valid, "workspace-signature");
  },
});

type DiskAction = "reset" | "write-failure" | "recover" | "view" | "acquire" | "evict";

async function openDisk() {
  // Only the external model and Nimbus provider are local substitutes.
  const boxes = new MemorySandboxes();
  boxes.run = () => ({
    exitCode: 0,
    stdout: "Filesystem blocks used free use% mount\nnimbus 100 25 75 25% /\n",
    stderr: "",
  });
  const id = computerId("tear");
  const computer = () => boxes.provider(id);
  const provider = fauxProvider();
  provider.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("save_skill", {
          name: "report",
          description: "Daily report",
          instructions: "Count orders.",
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText("Saved.")]),
  ]);
  const models = createModels();
  models.setProvider(provider.provider);
  const registry = createRegistry();
  registry.install(skillsExtension);
  const storage = new MemoryStorage();
  const open = () =>
    Harness.open(
      storage,
      { models, registry, env: () => new SandboxExecutionEnv(computer()) },
      appContext,
    );
  let session = await open();
  const root = await session.root(appContext, {
    agent: { model: { provider: "faux", modelId: "faux-1" }, tools: [saveSkillTool] },
  });
  const task = await session.createConversation({ ownership: { kind: "ownerless" } }, appContext);
  await session.commit(async (tx) => {
    await assignComputer(tx, root.id, "tear");
    (await tx.doc(SandboxAssignment, task.id)).id = "private";
  }, appContext);
  await boxes.provider("private").write("/home/user/plan", "keep");
  await (
    await root.submit({ type: "input", content: "Save a report skill." }, appContext)
  ).wait(appContext);
  const read = () => boxes.text(id, computer().root + "/" + skillPath("report"));
  const saved = read();
  if (!saved?.includes("Count orders.")) throw new Error("Missing saved skill");
  const mcp = sdkMcpPort(async () => {
    throw new Error("Unexpected MCP request");
  });
  const controls = new ComputerControls(computer, (port) =>
    restoreComputer(session, port, appContext, mcp, (_what, error) => {
      throw error;
    }),
  );
  let expected: string | undefined = saved;
  let evict = false;
  return {
    async act(op: DiskAction) {
      if (op === "evict") {
        evict = true;
        return true;
      }
      if (op === "acquire") {
        await session.commit(async (tx) => {
          await assignComputer(tx, task.id, "tear");
          await inheritComputer(tx, root.id, task.id);
        }, appContext);
        return true;
      }
      const running = controls.running;
      if (op === "view") {
        const count = boxes.calls.length;
        const view = await controls.view();
        return running === "reset"
          ? view.disk === undefined && count === boxes.calls.length
          : view.disk?.used === 25 * 1024;
      }
      if (!running)
        boxes.onWrite = () => {
          if (op === "write-failure") throw new Error("Disk full");
        };
      const result = await (op === "recover" ? controls.recover() : controls.reset("test"));
      if (running) return !result.ok && result.busy === true;
      if (!result.ok || result.serversDown) return false;
      if (op === "recover") return result.ended === 0;
      expected = op === "write-failure" ? undefined : saved;
      return op === "write-failure"
        ? result.unrestored?.join() === "report"
        : result.unrestored === undefined;
    },
    async settle() {
      // Reopen after the round drains. Closing the old harness would destroy MemoryStorage.
      if (evict) {
        session = await open();
        evict = false;
      }
    },
    async observe() {
      return {
        idle: controls.running === undefined,
        restored: read() === expected,
        owned:
          (await session.snapshot(SandboxAssignment, root.id, appContext))?.id === id &&
          (await session.snapshot(SandboxAssignment, task.id, appContext))?.id === "private" &&
          boxes.text("private", "/home/user/plan") === "keep",
      };
    },
    close: () => session.close(appContext),
  };
}

const diskHost = host({
  open: openDisk,
  act: (app, op: DiskAction) => app.act(op),
  settle: (app) => app.settle(),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});
export const diskTest = test<DiskAction, null, { disk: typeof diskHost }>({
  id: "workspace-computer",
  maxSteps: 10,
  concurrency: 3,
  hosts: { disk: diskHost },
  state: () => null,
  choices: () =>
    (["reset", "write-failure", "recover", "view", "acquire", "evict"] as const).map((op) =>
      choice<DiskAction>(op),
    ),
  act: (w, op) => {
    w.hosts.disk.send(op);
  },
  reply: (_w, _sent, result) => invariant(result, "computer-result"),
  check(w) {
    const { idle, restored, owned } = w.snapshots.disk;
    invariant(idle, "computer-idle");
    invariant(owned, "private-disk-preserved");
    invariant(restored, "skill-restored-or-reported");
  },
});
