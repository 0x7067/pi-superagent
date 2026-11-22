import type { Context } from "@earendil-works/chord/context";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  type ConversationId,
  defineDoc,
  defineSignal,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";

/**
 * The in-chat **Connect** card (docs/adr/0002-connectors.md, "The in-chat Connect card"): a bot's `connect_app` call
 * parks on it, as a Secure Form's does (src/vault.ts), holding no invocation. The card sits above the composer of the
 * bot's chat and in **Waiting for you**; its **Connect** starts a sign-in for the card's app, and a sign-in for that app
 * (and that account, when the card names one) that finishes wakes the call, whichever attempt it was. A failed sign-in
 * leaves the call waiting with the provider's words on the card, for **Retry**; a new message from the person closes
 * the card, and the run reads the message.
 */

/** A card waiting for the person. */
export type ConnectCard = {
  /** `card_<task>`. */
  readonly id: string;
  readonly conversationId: number;
  /** The parked call, which a finished sign-in wakes. */
  readonly taskId: number;
  /** The app to connect, by its id in the workspace. */
  readonly app: string;
  /** The account a Reconnect signs in again; absent for a new one. */
  readonly account?: string;
  /** The label a new account takes ("work"), or "". */
  readonly label: string;
  /** Why, in the bot's words. */
  readonly reason: string;
  readonly askedAt: number;
  /** The sign-in the card's **Connect** started last: **Reopen** opens it again while it waits. */
  readonly signIn?: { readonly id: string; readonly url: string; readonly at: number };
  /** The provider's words when the last sign-in failed: the card offers **Retry**. */
  readonly error?: string;
};

export const ConnectCards = defineDoc<{ cards: ConnectCard[] }>({
  kind: "app.connect-cards",
  version: 1,
  scope: "session",
  initial: () => ({ cards: [] }),
  checkpointWhen: () => false,
});

export const CONNECT_CARDS_KIND = "app.connect-cards";

/** How a card's wait ended: the app connected (as whom), or the person wrote instead. */
export const AppConnected = defineSignal({
  name: "app.connected",
  version: 1,
  schema: obj({
    outcome: oneOf(["connected", "dismissed"]),
    who: opt(str()),
    account: opt(str()),
  }),
});

export const CONNECTED_KEY = "connected";

/** A sign-in for `app` finished as `account`: every card waiting for it wakes. */
export async function wakeCards(
  harness: Pick<Harness, "signal" | "snapshot">,
  app: string,
  account: string,
  who: string,
  context: Context,
): Promise<number> {
  const cards = (await harness.snapshot(ConnectCards, context))?.cards ?? [];
  let woke = 0;
  for (const card of cards) {
    if (card.app !== app || (card.account !== undefined && card.account !== account)) continue;
    const result = await harness.signal(
      card.taskId as TaskId,
      AppConnected,
      CONNECTED_KEY,
      { outcome: "connected", who, account },
      context,
    );
    if (result === "delivered") woke += 1;
  }
  return woke;
}

/** The card's sign-in failed: its call keeps waiting, and the card shows the provider's words with **Retry**. */
export async function failCard(
  harness: Pick<Harness, "commit">,
  id: string,
  error: string,
  context: Context,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ConnectCards);
    const card = doc.cards.find((each) => each.id === id);
    if (card === undefined) return;
    card.error = error;
    delete card.signIn;
  }, context);
}

/** The card's **Connect** (or **Retry**) started a sign-in: **Reopen** opens it again while it waits. */
export async function cardSignIn(
  harness: Pick<Harness, "commit">,
  id: string,
  signIn: { readonly id: string; readonly url: string },
  now: number,
  context: Context,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ConnectCards);
    const card = doc.cards.find((each) => each.id === id);
    if (card === undefined) return;
    card.signIn = { ...signIn, at: now };
    delete card.error;
  }, context);
}

/**
 * The person wrote a new message in a conversation instead of connecting: each card waiting there closes, and its call
 * returns, so the run reads the message (`dismissForms`'s rule). The call's own wake removes the card.
 */
export async function dismissCards(
  harness: Pick<Harness, "signal" | "snapshot">,
  conversationId: ConversationId,
  context: Context,
): Promise<number> {
  const cards = (await harness.snapshot(ConnectCards, context))?.cards ?? [];
  let closed = 0;
  for (const card of cards) {
    if (card.conversationId !== conversationId) continue;
    const result = await harness.signal(
      card.taskId as TaskId,
      AppConnected,
      CONNECTED_KEY,
      { outcome: "dismissed" },
      context,
    );
    if (result === "delivered") closed += 1;
  }
  return closed;
}

/** A card as the app shows it: never the call it wakes. */
export const cardSummary = ({ taskId: _task, ...card }: ConnectCard): Omit<ConnectCard, "taskId"> =>
  card;
