import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { AuthEvent, AuthPrompt, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { KeyedSerialQueue } from "./serial.ts";

export type InstanceModel = { readonly provider: string; readonly modelId: string };
export type SetupModel = { readonly id: string; readonly name: string };
type Store = Pick<DurableObjectStorage, "get" | "put" | "list" | "delete">;

const prefix = "inference:credential:";

export function durableCredentials(storage: Store): CredentialStore {
  const queue = new KeyedSerialQueue<string>();
  const read = (providerId: string) => storage.get<Credential>(prefix + providerId);
  return {
    read,
    list: async () =>
      [...(await storage.list<Credential>({ prefix }))].map(([key, value]) => ({
        providerId: key.slice(prefix.length),
        type: value.type,
      })),
    modify: (providerId, modify) =>
      queue.run(providerId, async () => {
        const current = await read(providerId);
        const next = await modify(current);
        if (next !== undefined) await storage.put(prefix + providerId, next);
        return next ?? current;
      }),
    delete: (providerId) =>
      queue.run(providerId, async () => {
        await storage.delete(prefix + providerId);
      }),
  };
}

/** A shared deployment uses only its instance's credentials, including provider-scoped configuration. */
export const instanceModels = (credentials?: CredentialStore) =>
  builtinModels({
    ...(credentials === undefined ? {} : { credentials }),
    authContext: { env: async () => undefined, fileExists: async () => false },
  });

export type InstanceModels = ReturnType<typeof instanceModels>;

export function providerChoices(models: InstanceModels) {
  return models
    .getProviders()
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      methods: [
        ...(provider.auth.apiKey?.login === undefined
          ? []
          : [{ id: "api_key", name: provider.auth.apiKey.name }]),
        ...(provider.auth.oauth === undefined
          ? []
          : [
              {
                id: "oauth",
                name: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name,
              },
            ]),
      ],
    }))
    .filter(({ methods }) => methods.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

type BrowserPrompt = Omit<AuthPrompt, "signal"> & {
  readonly options?: readonly { id: string; label: string; description?: string }[];
};
type Pending = { readonly id: string; reply: (answer: string) => void };

export class ProviderSetup {
  readonly #models: InstanceModels;
  #active: { abort: AbortController; pending: Pending | undefined; id: string } | undefined;

  constructor(models: InstanceModels) {
    this.#models = models;
  }

  get busy(): boolean {
    return this.#active !== undefined;
  }

  async modelChoices(provider: string): Promise<SetupModel[]> {
    await this.#models.refresh({ providers: [provider] });
    return (await this.#models.getAvailable(provider)).map(({ id, name }) => ({ id, name }));
  }

  async probe(selection: InstanceModel, sessionId: string, signal: AbortSignal): Promise<boolean> {
    const { provider, modelId } = selection;
    await this.#models.refresh({ providers: [provider], signal });
    const model = this.#models.getModel(provider, modelId);
    if (model === undefined || (await this.#models.checkAuth(provider, { signal })) === undefined)
      return false;
    const result = await this.#models.completeSimple(
      model,
      { messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] },
      { maxTokens: 256, sessionId, signal },
    );
    return (
      result.stopReason !== "error" &&
      result.stopReason !== "aborted" &&
      result.content.some((block) => block.type === "text" && block.text.trim() !== "")
    );
  }

  start(provider: string, method: string, deviceId: string): Response {
    if (method !== "api_key" && method !== "oauth")
      return Response.json({ error: "Choose a supported sign-in method" }, { status: 400 });
    const choice = providerChoices(this.#models).find(({ id }) => id === provider);
    if (choice === undefined || !choice.methods.some(({ id }) => id === method))
      return Response.json(
        { error: "This provider does not support that sign-in method" },
        { status: 400 },
      );
    this.#active?.abort.abort();
    const abort = new AbortController();
    const active: { abort: AbortController; id: string; pending: Pending | undefined } = {
      abort,
      id: crypto.randomUUID(),
      pending: undefined,
    };
    this.#active = active;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start: (controller) => {
        const send = (event: object) => {
          if (!abort.signal.aborted)
            controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        };
        const prompt = ({ signal: promptSignal, ...details }: AuthPrompt): Promise<string> => {
          const promptId = crypto.randomUUID();
          const safe: BrowserPrompt = details;
          return new Promise((resolve, reject) => {
            const combined =
              promptSignal === undefined ? signal : AbortSignal.any([signal, promptSignal]);
            combined.throwIfAborted();
            const stop = () => {
              if (active.pending === pending) active.pending = undefined;
              reject(new Error("Sign-in ended"));
            };
            const pending: Pending = {
              reply: (answer) => {
                combined.removeEventListener("abort", stop);
                active.pending = undefined;
                resolve(answer);
              },
              id: promptId,
            };
            active.pending = pending;
            combined.addEventListener("abort", stop, { once: true });
            send({ event: "prompt", details: safe, flowId: active.id, promptId });
          });
        };
        send({ event: "start", flowId: active.id });
        void this.#models
          .login(
            provider,
            method,
            {
              signal,
              prompt,
              notify: (details: AuthEvent) => send({ event: "notice", details }),
            },
            { getDeviceId: () => deviceId, agentName: "pi-superagent" },
          )
          .then(async () => {
            send({ event: "complete", provider, models: await this.modelChoices(provider) });
          })
          .catch(() => {
            send({
              event: "error",
              message: "Sign-in didn’t complete. Try again or choose another method.",
            });
          })
          .finally(() => {
            if (this.#active === active) this.#active = undefined;
            if (!abort.signal.aborted) controller.close();
            else {
              try {
                controller.close();
              } catch {
                /* reader disconnected */
              }
            }
          });
      },
      cancel: () => abort.abort(),
    });
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
    });
  }

  answer(flowId: string, promptId: string, answer: string): boolean {
    const active = this.#active;
    if (active?.id !== flowId || active.pending?.id !== promptId) return false;
    active.pending.reply(answer);
    return true;
  }
}
