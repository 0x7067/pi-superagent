import { type ConversationId, defineExtension, section, type Tx } from "@earendil-works/pi-durable";
import type { LaptopMachine } from "./laptop/protocol.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import { SandboxAssignment } from "./subagents.ts";

/**
 * The workspace's computer (ADR 0001): one Nimbus sandbox that belongs to the session, not to a task, so it outlives
 * every turn and every subagent. The main conversation and every chat a person starts run their tools
 * there, and share its files, as Grok Bot's Bots share "a persistent cloud computer with a browser, filesystem, and
 * terminal" (https://docs.x.ai/grok-bot/computer-and-apps#one-computer-shared-by-all-your-bots). Subagents keep
 * sandboxes of their own, made for one job and released with it.
 */
export const computerId = (sessionKey: string): string => `${sessionKey}-computer`;

/**
 * Points a conversation's tools at the workspace's computer. A conversation that already has a sandbox keeps it: an
 * assignment is the conversation's own record, and replacing it would move its files out from under it.
 */
export async function assignComputer(
  tx: Tx,
  conversationId: ConversationId,
  sessionKey: string,
): Promise<void> {
  const assignment = await tx.doc(SandboxAssignment, conversationId);
  if (assignment.id !== undefined) return;
  assignment.id = computerId(sessionKey);
  assignment.kind = "nimbus";
  assignment.shared = true;
}

/** A fork runs where its parent runs when that is the workspace's computer; a task's own sandbox stays the task's. */
export async function inheritComputer(
  tx: Tx,
  parent: ConversationId,
  fork: ConversationId,
): Promise<void> {
  const from = await tx.doc(SandboxAssignment, parent);
  if (from.shared !== true || from.id === undefined) return;
  const to = await tx.doc(SandboxAssignment, fork);
  if (to.id !== undefined) return;
  to.id = from.id;
  if (from.kind !== undefined) to.kind = from.kind;
  to.shared = true;
}

export const COMPUTER_GUIDE =
  "You have a computer of your own: a persistent Nimbus machine shared by every conversation of this workspace, " +
  "which keeps its files between conversations, restarts and days. Your home directory is /home/user, and relative " +
  "paths resolve against it. It has a shell with the usual Unix commands, node, bun, npm, git, python, ruby and " +
  "clang; it has no Docker, no apt and no browser of its own: the browser_ tools reach the workspace's browser. " +
  "Use it for quick work with files, commands and code. Put work " +
  "that is long or can run in parallel in a subagent instead, which gets a sandbox of its own. Never store a " +
  "password, token or key on it: anything on it is readable by every conversation of the workspace. It needs none: " +
  "what it sends to a connected app's host is signed on the way out, and git reaches GitHub over https " +
  "(https://github.com/<owner>/<repo>.git) with the GitHub connector's token when GitHub is connected.";

/** The computer's prompt section, selected by every conversation that runs on it. */
export const computerExtension = defineExtension({
  name: "computer",
  sections: [section("computer", () => COMPUTER_GUIDE, { tag: false })],
});

/** Where a bot's use of the computer is recorded, for the supervisor to read its disk only after one. */
export type ComputerUse = {
  /** A conversation that runs on the computer is about to run a turn there. */
  readonly mark: () => void;
  /** Whether a bot used the computer since the last call, which this one clears. */
  readonly take: () => Promise<boolean>;
};

/** The computer's disk: bytes taken, against the most it holds (Nimbus's is the 10 GB a Durable Object stores). */
export type DiskUsage = { readonly used: number; readonly total: number };

/** A file or folder on the computer, and the bytes it takes. */
export type DiskEntry = { readonly path: string; readonly bytes: number };

/**
 * When the computer is almost full: a bot tells the person once at this share of the disk used, as Grok Bot's does
 * (https://docs.x.ai/grok-bot/computer-and-apps#work-with-files), and is told again only after the disk fell below
 * {@link DISK_CLEAR_PERCENT}, so a disk that hovers at the line is not a notice on every look.
 */
export const DISK_FULL_PERCENT = 90;
export const DISK_CLEAR_PERCENT = 85;

/** How many of the biggest entries the notice names. */
const BIGGEST_COUNT = 5;

export const diskPercent = ({ used, total }: DiskUsage): number =>
  total <= 0 ? 0 : Math.round((used / total) * 100);

/**
 * `df -k /`'s line for `/`: Nimbus reports its SQLite filesystem's size as the storage limit and its available
 * space as the limit less what the database takes, so what is taken is the size less what is available.
 */
export function parseDf(output: string): DiskUsage {
  const row = output
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .find((words) => words.at(-1) === "/");
  // Read from the end, so a filesystem's name with a space in it moves nothing: size, used, available, use%, mount.
  const size = Number(row?.at(-5));
  const available = Number(row?.at(-3));
  if (row === undefined || !Number.isFinite(size) || !Number.isFinite(available))
    throw new Error(`df did not report the computer's disk: ${output.trim().slice(0, 200)}`);
  const total = size * 1024;
  return { used: Math.max(0, total - available * 1024), total };
}

/** The computer's disk now. */
export async function diskUsage(computer: Pick<SandboxPort, "exec">): Promise<DiskUsage> {
  const result = await computer.exec("df -k /", { timeoutMs: 30_000 });
  if (result.exitCode !== 0)
    throw new Error(`df failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  return parseDf(result.stdout);
}

/**
 * The biggest entries `du -k` listed, as a person would name them: only entries with nothing of theirs listed below
 * them, so a home folder that holds the big ones is never named in their place. The listing goes three levels deep
 * from `/` (`/home/user/<folder>`), and leaves out what takes less than a megabyte.
 */
export function parseBiggest(output: string, count = BIGGEST_COUNT): DiskEntry[] {
  const listed = output.split("\n").flatMap((line) => {
    const tab = line.indexOf("\t");
    const kilobytes = Number(line.slice(0, tab));
    const path = line.slice(tab + 1);
    return tab <= 0 || !Number.isFinite(kilobytes) || path === "/" || path === ""
      ? []
      : [{ path, bytes: kilobytes * 1024 }];
  });
  const paths = listed.map(({ path }) => path);
  return listed
    .filter(({ path }) => !paths.some((other) => other.startsWith(`${path}/`)))
    .sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path))
    .slice(0, count);
}

/** The biggest files and folders on the computer, biggest first. */
export async function biggestEntries(computer: Pick<SandboxPort, "exec">): Promise<DiskEntry[]> {
  // A directory du could not read makes it exit 1 with the rest listed; what it listed is still the answer.
  const result = await computer.exec("du -k -a -d 3 -t 1M --exclude=/proc --exclude=/dev /", {
    timeoutMs: 120_000,
  });
  return parseBiggest(result.stdout);
}

/** Bytes as a person reads them: `4.1 GB`, `730.0 MB`, `12 KB`. */
export const sizeWords = (bytes: number): string =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1e3)} KB`;

/**
 * What the main conversation's bot is told when the computer crossed {@link DISK_FULL_PERCENT}: the disk and its
 * biggest entries, to tell the person once and offer to delete. Deleting is the bot's own work on the computer, after
 * the person's yes in the chat: the notice deletes nothing.
 */
export const lowDiskReport = (disk: DiskUsage, biggest: readonly DiskEntry[]): string =>
  `[computer] The workspace's computer is almost full: ${sizeWords(disk.used)} of ${sizeWords(disk.total)} used ` +
  `(${diskPercent(disk)}%). ` +
  (biggest.length === 0
    ? "No single file or folder of a megabyte or more stands out. "
    : `Its biggest files and folders: ${biggest.map(({ path, bytes }) => `${path} (${sizeWords(bytes)})`).join(", ")}. `) +
  "Tell the person once, in one short message, naming these with their sizes, and offer to delete them. Delete " +
  "nothing unless they say yes, and then only what they said yes to. Your conversations are not on the computer, " +
  "so no cleanup touches them.";

/** What a person can do to the computer from Settings → Computer. */
export type ComputerAction = "recover" | "reset";

/**
 * What a reset could not put back: the saved skills whose files it could not write, and the MCP servers added by
 * command that did not answer once started again.
 */
export type RestoreOutcome = {
  readonly unrestored?: readonly string[];
  readonly serversDown?: readonly string[];
};

export type ComputerOutcome =
  | ({ readonly ok: true; readonly ended?: number } & RestoreOutcome)
  /** `busy`: refused because a recovery or reset is still running. */
  | { readonly ok: false; readonly error: string; readonly busy?: true };

/** The computer as Settings → Computer shows it: its disk when it answered, and the action under way, if any. */
export type ComputerView = {
  readonly disk?: DiskUsage;
  readonly running?: ComputerAction;
  readonly error?: string;
  /** The person's own machines connected beside the computer now (ADR 0003): name, OS, shell and home folder. */
  readonly laptops?: readonly LaptopMachine[];
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Recover and Reset of the workspace's computer (Grok Bot's Settings → Computer,
 * https://docs.x.ai/grok-bot/computer-and-apps#update-recover-or-reset-the-computer), as Nimbus can do them. Every
 * write on Nimbus is already saved, so there is no "save what it can" step:
 *
 * - **Recover** ends every command, shell and server running on the computer and keeps every file: a computer stuck
 *   on work that does not end starts fresh, and the work it interrupted fails where it ran, as a killed command does.
 * - **Reset** erases the computer (Nimbus `destroy`): every file, installed tool and server goes, and it starts empty
 *   on its next use but for what the session keeps of it, which goes back on (the saved skills, the command MCP
 *   servers).
 *
 * Neither touches the conversations, the browser and its sign-ins, connected apps or the vault, which live outside the
 * computer. One runs at a time, as Grok Bot asks: a second one while one runs is refused.
 */
export class ComputerControls {
  #running: ComputerAction | undefined;
  readonly #computer: () => SandboxPort;
  readonly #restore: ((computer: SandboxPort) => Promise<RestoreOutcome>) | undefined;

  /** `restore` puts back on an erased computer what the session keeps of it (src/computer-restore.ts). */
  constructor(
    computer: () => SandboxPort,
    restore?: (computer: SandboxPort) => Promise<RestoreOutcome>,
  ) {
    this.#computer = computer;
    this.#restore = restore;
  }

  get running(): ComputerAction | undefined {
    return this.#running;
  }

  async view(): Promise<ComputerView> {
    const running = this.#running === undefined ? {} : { running: this.#running };
    // A reset under way has the computer to itself: its disk is read once it is done.
    if (this.#running === "reset") return running;
    try {
      return { ...running, disk: await diskUsage(this.#computer()) };
    } catch (error) {
      return { ...running, error: `The computer did not answer: ${errorText(error)}` };
    }
  }

  recover(): Promise<ComputerOutcome> {
    return this.#once("recover", async (computer) => {
      if (computer.recover === undefined) throw new Error("This computer cannot be recovered");
      return { ended: await computer.recover() };
    });
  }

  /** Erases the computer, and puts back on it what the session keeps of it. */
  reset(reason: string): Promise<ComputerOutcome> {
    return this.#once("reset", async (computer) => {
      await computer.destroy(reason);
      return (await this.#restore?.(computer)) ?? {};
    });
  }

  async #once(
    action: ComputerAction,
    work: (computer: SandboxPort) => Promise<{ readonly ended?: number } & RestoreOutcome>,
  ): Promise<ComputerOutcome> {
    if (this.#running !== undefined)
      return {
        ok: false,
        busy: true,
        error: `The computer's ${this.#running === "reset" ? "reset" : "recovery"} is still running; wait for it to finish`,
      };
    this.#running = action;
    try {
      return { ok: true, ...(await work(this.#computer())) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    } finally {
      this.#running = undefined;
    }
  }
}
