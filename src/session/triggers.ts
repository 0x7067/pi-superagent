import { triggerPath } from "../trigger-path.ts";
// The workspace's event triggers as a person lists, makes and deletes them in the app, and the calls that fire them
// (src/triggers.ts, src/trigger-routes.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { triggerEmailAddress } from "../email.ts";
import {
  attributesFrom,
  createTrigger as makeTrigger,
  deleteTrigger as removeTrigger,
  deliverWebhook,
  type EventOutcome,
  listTriggers,
  type MadeTrigger,
  type TriggerEvent,
  TriggerRefusal,
  type TriggerSummary,
  triggerConversation,
  triggerExpired,
} from "../triggers.ts";
import type { SessionHost } from "./host.ts";

/** A trigger's URL: on the origin people reach this session at, once one has; its path until then. */
export const triggerUrl = (host: SessionHost, id: string): string =>
  `${host.origin ?? ""}${triggerPath(
    id,
    host.workspace === undefined ? undefined : { workspace: host.workspace },
  )}`;

/** Every event trigger of the workspace's bots, with the URL each one's calls go to, and `expired` once its until passed. */
export async function triggers(
  host: SessionHost,
  origin: string,
): Promise<{
  readonly triggers: ReadonlyArray<
    TriggerSummary & { readonly url: string; readonly expired?: true }
  >;
}> {
  host.refuseErased();
  await host.noteOrigin(origin);
  const found = await listTriggers(host.harness, await host.bots(), BACKGROUND_CONTEXT);
  const now = Date.now();
  return {
    triggers: found.map((trigger) => ({
      ...trigger,
      url: triggerUrl(host, trigger.id),
      ...(triggerExpired(trigger, now) ? { expired: true as const } : {}),
    })),
  };
}

/**
 * A person makes a trigger on one of the workspace's bots, the main conversation when they name none. The answer
 * carries the key and the email alias (with the address it makes, while the workspace takes email), which nothing
 * stores: this is the one time they are shown. `until`, `match`, `batchMinutes` and `workflow` come as the request
 * sent them, and are checked here.
 */
export async function createTrigger(
  host: SessionHost,
  input: {
    readonly origin: string;
    readonly conversationId?: number;
    readonly instruction: string;
    readonly by: string;
    readonly until?: unknown;
    readonly match?: unknown;
    readonly batchMinutes?: unknown;
    readonly workflow?: unknown;
  },
): Promise<
  | {
      readonly ok: true;
      readonly made: MadeTrigger & { readonly url: string; readonly email?: string };
    }
  | { readonly ok: false; readonly error: string }
> {
  host.refuseErased();
  await host.noteOrigin(input.origin);
  try {
    const made = await makeTrigger(
      host.harness,
      {
        conversationId: (input.conversationId ?? ROOT_CONVERSATION_ID) as ConversationId,
        instruction: input.instruction,
        by: input.by,
        attributes: attributesFrom(input),
      },
      (id) => host.isBot(id),
      BACKGROUND_CONTEXT,
    );
    const email = await triggerEmailAddress(made.emailAlias, host.harness, BACKGROUND_CONTEXT);
    return {
      ok: true,
      made: {
        ...made,
        url: triggerUrl(host, made.trigger.id),
        ...(email === undefined ? {} : { email }),
      },
    };
  } catch (error) {
    if (error instanceof TriggerRefusal) return { ok: false, error: error.message };
    throw error;
  }
}

/** Deletes a trigger; true when one was deleted. */
export async function deleteTrigger(
  host: SessionHost,
  id: string,
): Promise<{ readonly deleted: boolean }> {
  host.refuseErased();
  return { deleted: await removeTrigger(host.harness, id, BACKGROUND_CONTEXT) };
}

/**
 * A call to one of this workspace's triggers. Accepted once the event is durably admitted to its bot's conversation
 * as a follow-up; the bot's run is not awaited. A trigger whose bot a person is deleting is unknown already.
 */
export async function hook(
  host: SessionHost,
  call: { readonly triggerId: string; readonly key: string; readonly event: TriggerEvent },
): Promise<EventOutcome> {
  host.refuseErased();
  const conversationId = triggerConversation(call.triggerId);
  if (conversationId === undefined || host.deleting(conversationId)) return { kind: "unknown" };
  // Armed before admitting work, as for a prompt.
  await host.arm({ ...host.harness.wake(), active: true });
  // The gate a work turn reads: a ceiling reached, a provider's refusal or a person's mute (which means "act on
  // nothing") refuses the event, and the sender's retry after the pause finds it open.
  return deliverWebhook(host.harness, call, () => host.agent.spend.work(), BACKGROUND_CONTEXT);
}
