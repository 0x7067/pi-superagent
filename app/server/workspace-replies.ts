import { json, type Feature } from "./core.ts";

// A test can hold a reply even after the workspace has applied the operation.
const heldReplies = new Map<
  string,
  {
    readonly arrived: PromiseWithResolvers<void>;
    readonly resume: PromiseWithResolvers<void>;
  }
>();

const resources = [
  "approval",
  "approval-rules",
  "apps",
  "computer-status",
  "computer-still",
  "conversation-create",
  "config",
  "hand-back",
  "primary-bot",
  "spend",
  "triggers",
  "workspace",
] as const;
const replyControl = new RegExp(
  `^/test/workspace-reply/(hold|wait|release)/([^/]+)/(${resources.join("|")})/(GET|PUT|DELETE|POST)$`,
  "u",
);

const replyKey = (scope: string, resource: string, method: string): string =>
  `${scope}/${resource}/${method}`;

export async function workspaceReply<T>(
  scope: string,
  resource: (typeof resources)[number],
  method: string,
  answer: T | Promise<T>,
): Promise<T> {
  const held = heldReplies.get(replyKey(scope, resource, method));
  const response = await answer;
  if (held !== undefined) {
    held.arrived.resolve();
    await held.resume.promise;
  }
  return response;
}

export const workspaceReplies: Feature = {
  select() {
    for (const reply of heldReplies.values()) reply.resume.resolve();
    heldReplies.clear();
  },
  open: [
    (request, { path }) => {
      const control = replyControl.exec(path);
      if (request.method !== "POST" || control === null) return undefined;
      const [, action, scope, resource, method] = control;
      const key = replyKey(scope, resource, method);
      if (action === "hold") {
        if (heldReplies.has(key)) return json({ ok: false }, 409);
        heldReplies.set(key, { arrived: Promise.withResolvers(), resume: Promise.withResolvers() });
        return json({ ok: true });
      }
      const held = heldReplies.get(key);
      if (held === undefined) return json({ ok: false }, 404);
      if (action === "wait") return held.arrived.promise.then(() => json({ ok: true }));
      heldReplies.delete(key);
      held.resume.resolve();
      return json({ ok: true });
    },
  ],
};
