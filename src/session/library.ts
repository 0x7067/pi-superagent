// The Library: what the bots published and saved, as the app lists it, shares it and opens it (src/pages.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { listContactableBots } from "../person-chat.ts";
import {
  Library,
  type LibraryItem,
  type LibraryKind,
  newShareToken,
  resolveCapability,
  signGrant,
  snapshotPath,
  WORKSPACE_PAGE_PREFIX,
} from "../pages.ts";
import { InvalidClientCommand, type LibraryAction, type LibraryItemSummary } from "../protocol.ts";
import { REPO_SESSION_ID } from "../workspaces.ts";
import { answer, apiBase, type CommandHandlers, type SessionHost } from "./host.ts";

/** The workspace in the paths of its pages: `repo`, or `w-<id>` for a person's workspace. */
const pageScope = (host: SessionHost): string =>
  host.workspace === undefined ? REPO_SESSION_ID : `${WORKSPACE_PAGE_PREFIX}${host.workspace}`;

/** The Library as the app lists it: newest first, each item with its bot's name and the paths that open it. */
export async function librarySummaries(host: SessionHost): Promise<LibraryItemSummary[]> {
  const items = (await host.harness.snapshot(Library, BACKGROUND_CONTEXT))?.items ?? [];
  if (items.length === 0) return [];
  const bots = new Map(
    (await listContactableBots(host.harness, BACKGROUND_CONTEXT)).map((bot) => [
      bot.id as number,
      bot.name,
    ]),
  );
  const open = `${apiBase(host.workspace)}pages`;
  return items
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      conversationId: item.conversationId,
      bot: bots.get(item.conversationId) ?? `Chat ${item.conversationId}`,
      at: item.at,
      updatedAt: item.updatedAt,
      open: `${open}/${item.id}`,
      ...(item.share === undefined ? {} : { shared: `/api/p/${pageScope(host)}/${item.share}/` }),
      ...(item.kind === "page" && item.embed === true ? { embed: true as const } : {}),
      version: item.version,
    }));
}

async function manageLibrary(host: SessionHost, id: string, action: LibraryAction): Promise<void> {
  const removed = await host.harness.commit(async (tx) => {
    const library = await tx.doc(Library);
    const index = library.items.findIndex((item) => item.id === id);
    const item = library.items[index];
    if (item === undefined) throw new InvalidClientCommand(`The Library has no item ${id}`);
    if (action === "share") item.share ??= newShareToken();
    // A new share after this one gets a new token, so the link given out before stays dead.
    if (action === "unshare") delete item.share;
    if (action === "remove") library.items.splice(index, 1);
    return action === "remove";
  }, BACKGROUND_CONTEXT);
  if (removed) await host.pages.prune(id);
}

/**
 * The path a signed-in person opens an item at: a grant on the public pages path, good for a few hours, so the page's
 * own files load without the app's credentials. The caller has checked the person's sign-in.
 */
export async function pageGrant(host: SessionHost, id: string): Promise<string | undefined> {
  host.refuseErased();
  const library = await host.harness.snapshot(Library, BACKGROUND_CONTEXT);
  if (library === undefined || library.key === "") return undefined;
  if (!library.items.some((item) => item.id === id)) return undefined;
  return `/api/p/${pageScope(host)}/${await signGrant(library.key, id, Date.now())}/`;
}

/** One file of the item a share token or a grant opens, or `undefined` for a link that opens nothing. */
export async function pageFile(
  host: SessionHost,
  capability: string,
  rest: string,
): Promise<
  | {
      readonly kind: LibraryKind;
      readonly title: string;
      readonly path: string;
      readonly type: string;
      readonly bytes: Uint8Array;
    }
  | undefined
> {
  host.refuseErased();
  const library = await host.harness.snapshot(Library, BACKGROUND_CONTEXT);
  const item: LibraryItem | undefined = await resolveCapability(library, capability, Date.now());
  if (item === undefined) return undefined;
  const path = snapshotPath(rest, item.entry);
  if (path === undefined) return undefined;
  const file = await host.pages.get(item.id, item.version, path);
  return file === undefined ? undefined : { kind: item.kind, title: item.title, ...file };
}

export const libraryCommands: Pick<CommandHandlers, "library.manage" | "library.grant"> = {
  "library.manage": async (host, socket, command) => {
    // A person's own decision: only the app shares an item, and the item's bot is never asked.
    await manageLibrary(host, command.itemId, command.action);
    answer(host, socket, command);
  },
  "library.grant": async (host, socket, command) => {
    // The socket is the person's signed-in connection, on a native app too, where a frame of /api/pages/<id> would
    // carry neither a device token nor an Access cookie: the grant it answers opens the page by itself.
    const grant = await pageGrant(host, command.itemId);
    host.send(
      socket,
      grant === undefined
        ? {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: false,
            error: { code: "not_found", message: `The Library has no item ${command.itemId}` },
          }
        : {
            type: "command.result",
            command: command.type,
            requestId: command.requestId,
            ok: true,
            grant,
          },
    );
  },
};
