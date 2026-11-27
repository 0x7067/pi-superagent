import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type CommitChange,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  type EntryRecord,
  LiveDoc,
  type LiveState,
  type Page,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { MadeForks } from "../fork.ts";
import { chatName, PersonChat, type PersonChatValue, pictureOf } from "../person-chat.ts";
import { type ConversationSummary, inSession } from "../protocol.ts";
import { chatFailed, FailedRows } from "../row-failure.ts";
import { entrySaid, lastSaidBack } from "../said.ts";
import { CONVERSATION_PAGE_SIZE, type SessionHost } from "./host.ts";

// A bot's latest words are seldom more than one turn of work behind its last entry.
const SAID_PAGE_SIZE = 20;
const SAID_SCAN_LIMIT = 200;

function hasRow(
  id: ConversationId,
  chat: PersonChatValue | undefined,
  forkTitle: string | undefined,
) {
  return chat !== undefined || id === ROOT_CONVERSATION_ID || forkTitle !== undefined;
}

function summary({
  record,
  chat,
  forkTitle,
  said,
  failed,
}: {
  readonly record: ConversationRecord;
  readonly chat?: PersonChatValue;
  readonly forkTitle?: string;
  readonly said?: string;
  readonly failed?: boolean;
}): ConversationSummary {
  const { id, parent, owner } = record;
  const title = chat === undefined ? forkTitle : chatName(chat);
  return {
    id,
    ...(parent === undefined ? {} : { forkParent: parent.conversationId }),
    ...(owner === undefined ? {} : { owner: { conversationId: owner.conversationId } }),
    ...(title === undefined || title === "" ? {} : { title }),
    ...(chat === undefined
      ? {}
      : chat.members === undefined
        ? { picture: pictureOf(chat, id) }
        : { members: chat.members }),
    ...(chat?.label === undefined ? {} : { label: chat.label }),
    ...(chat?.archived === true ? { archived: true as const } : {}),
    ...(chat?.pinnedAt === undefined ? {} : { pinnedAt: chat.pinnedAt }),
    ...(said === undefined || said === "" ? {} : { said }),
    ...(failed === undefined ? {} : { failed }),
  };
}

type Options = {
  readonly host: Pick<SessionHost, "harness" | "deleting">;
  readonly publish: (conversation: ConversationSummary) => void;
  readonly reportError: (message: string, error: unknown) => void;
};

/** The conversations clients list and what each visible row says, from snapshots and later commits. */
export class ConversationRows {
  readonly #options: Options;
  readonly #failed = new FailedRows();

  constructor(options: Options) {
    this.#options = options;
  }

  async snapshot(): Promise<readonly ConversationSummary[]> {
    const { harness, deleting } = this.#options.host;
    const { records, forkTitles } = await harness.commit(async (tx) => {
      const records: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        records.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      const forks = (await tx.doc(MadeForks)).forks;
      return {
        records,
        forkTitles: Object.fromEntries(Object.entries(forks).map(([id, fork]) => [id, fork.title])),
      };
    }, BACKGROUND_CONTEXT);

    const conversations: ConversationSummary[] = [];
    for (const record of records) {
      if (deleting(record.id)) continue;
      const chat = await this.#personChat(record.id);
      if (!inSession(record) && chat === undefined) continue;
      const forkTitle = forkTitles[String(record.id)];
      // Task-owned conversations still carry the links Activity needs. Only visible rows get a line and failed state.
      const shown = hasRow(record.id, chat, forkTitle);
      const said = shown ? await this.#lastSaid(record.id) : "";
      const failed =
        shown &&
        (await this.#chatFailed(await harness.snapshot(LiveDoc, record.id, BACKGROUND_CONTEXT)));
      this.#failed.turned(record.id, failed);
      conversations.push(summary({ record, chat, forkTitle, said, failed: failed || undefined }));
    }
    return conversations;
  }

  observe(change: CommitChange): void {
    const { publish, reportError } = this.#options;
    if (change.type === "conversation" && change.value.owner !== undefined) {
      publish(summary({ record: change.value }));
    } else if (change.type === "entry" && entrySaid(change.value) !== undefined) {
      void this.#update(change.value.conversationId).catch((error: unknown) =>
        reportError("Sending a row's last line failed", error),
      );
    } else if (
      change.type === "document" &&
      change.kind === "change" &&
      change.conversationId !== undefined
    ) {
      const id = change.conversationId;
      if (change.record.kind === LiveDoc.definition.kind) {
        const live = change.value as unknown as LiveState;
        void this.#failed
          .note(
            id,
            () => this.#chatFailed(live),
            (failed) => this.#update(id, failed),
          )
          .catch((error: unknown) => reportError("Sending a row's failed state failed", error));
      } else if (change.record.kind === PersonChat.definition.kind) {
        const chat = change.value as unknown as PersonChatValue;
        // Metadata changes can be sent immediately. Clients retain the previous line and failure state.
        if (chat.chat === true) publish(summary({ record: { id }, chat }));
      }
    }
  }

  async #update(id: ConversationId, failed?: boolean): Promise<void> {
    const { host, publish } = this.#options;
    if (host.deleting(id)) return;
    const { record, forkTitle } = await host.harness.commit(
      async (tx) => ({
        record: await tx.conversation(id),
        forkTitle: (await tx.doc(MadeForks)).forks[String(id)]?.title,
      }),
      BACKGROUND_CONTEXT,
    );
    if (record === undefined) return;
    const chat = await this.#personChat(id);
    if (!hasRow(id, chat, forkTitle)) return;
    const said = await this.#lastSaid(id);
    // An explicit false clears a previously failed row. An absent status leaves the client’s status alone.
    if (said === "" && failed === undefined) return;
    publish(summary({ record, chat, forkTitle, said, failed }));
  }

  async #personChat(id: ConversationId): Promise<PersonChatValue | undefined> {
    const chat = await this.#options.host.harness.snapshot(PersonChat, id, BACKGROUND_CONTEXT);
    return chat?.chat === true ? chat : undefined;
  }

  #chatFailed(live: LiveState | undefined): Promise<boolean> {
    return chatFailed(live, (id) =>
      this.#options.host.harness.commit((tx) => tx.entry(id), BACKGROUND_CONTEXT),
    );
  }

  #lastSaid(conversationId: ConversationId): Promise<string> {
    return this.#options.host.harness.commit(async (tx) => {
      let page: Page<EntryRecord, Cursor> | undefined;
      let index = 0;
      let read = 0;
      return lastSaidBack(async () => {
        if (page === undefined || index === page.items.length) {
          if (read >= SAID_SCAN_LIMIT || (page !== undefined && page.next === undefined))
            return undefined;
          page = await tx.scanEntries(
            { conversationId, order: "descending" },
            SAID_PAGE_SIZE,
            page?.next,
          );
          index = 0;
          read += page.items.length;
          if (page.items.length === 0) return undefined;
        }
        return page.items[index++];
      });
    }, BACKGROUND_CONTEXT);
  }
}
