import { json, type Feature } from "./core.ts";

// A test can hold a reply after the workspace has handled the operation.
const heldReplies = new Map<
  string,
  {
    readonly arrived: PromiseWithResolvers<void>;
    readonly resume: PromiseWithResolvers<void>;
  }
>();

const resources = new Set<string>();
const replyControl =
  /^\/test\/workspace-reply\/(hold|wait|release)\/([^/]+)\/([^/]+)\/(GET|POST|PUT|DELETE)$/u;

const replyKey = (scope: string, resource: string, method: string): string =>
  `${scope}/${resource}/${method}`;

/** Declare the feature's delayable reply before any test can hold it. */
export function workspaceReplyFor(resource: string) {
  if (resources.has(resource)) throw new Error(`Duplicate workspace reply resource: ${resource}`);
  resources.add(resource);

  return async function reply<Reply>(
    scope: string,
    method: string,
    answer: Reply | Promise<Reply>,
  ): Promise<Reply> {
    const held = heldReplies.get(replyKey(scope, resource, method));
    const response = await answer;
    if (held !== undefined) {
      held.arrived.resolve();
      await held.resume.promise;
    }
    return response;
  };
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
      if (!resources.has(resource)) return undefined;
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
