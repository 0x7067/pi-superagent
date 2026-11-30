import { obj, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  defineExtension,
  type DocumentReader,
  type Harness,
  type ToolExecutionApi,
  section,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/**
 * Skills (ADR 0001): a reusable set of instructions for a task, saved by a bot from the work it just did and rerun by
 * name, as Grok Bot's are ("A skill is a reusable set of instructions for how to do a task",
 * https://docs.x.ai/grok-bot/skills-routines-and-automations). The instructions are a file on the workspace's computer,
 * `skills/<name>/SKILL.md`, which a person or a bot can read and edit like any file; the session keeps the library's
 * index, the name and one line on when to use each, so the prompt lists every skill without reading the computer before
 * each request. The library is the workspace's: every bot sees every skill.
 *
 * Bots save concurrently, and a save can rerun after an eviction, so a save is one commit of its text, its place in
 * the library and its receipt. The file is written from the session's newest save afterwards, never from the call's
 * own arguments, so a slow or rerun call cannot put an older save over a newer one. A listed skill's description moves
 * on only to a save whose file was written, so a write that fails leaves it describing what the file still holds.
 */
export const SAVE_SKILL_TOOL_NAME = "save_skill";
export const REMOVE_SKILL_TOOL_NAME = "remove_skill";

export const SKILLS_DIRECTORY = "skills";
export const skillPath = (name: string): string => `${SKILLS_DIRECTORY}/${name}/SKILL.md`;

export type SkillEntry = {
  readonly name: string;
  /** When to use it, in one line: what the prompt lists. */
  readonly description: string;
  /** When it was saved last, in Unix milliseconds. */
  readonly at: number;
  /**
   * The save whose file was written, which the description is of: 0 for a new skill whose first write has not
   * succeeded yet, and absent in an entry saved before saves were numbered, which any later save replaces.
   */
  readonly save?: number;
};

export const SkillLibrary = defineDoc<{
  skills: SkillEntry[];
  /**
   * How many saves the library has taken: each save's number, which orders saves of one name. Absent in a library
   * saved before saves were numbered.
   */
  saves?: number;
}>({
  kind: "app.skills",
  version: 1,
  scope: "session",
  initial: () => ({ skills: [], saves: 0 }),
  checkpointWhen: () => false,
});

type SkillText = { description: string; instructions: string; at: number; save: number };

/**
 * A skill's newest save, which its file is written from; `save` is its number in the library. It stays when the skill
 * is removed, as the file does, so a write still under way ends on the newest save.
 */
const SkillText = defineDocFamily<SkillText, null>({
  kind: "app.skill",
  family: true,
  version: 1,
  scope: "session",
  initial: () => ({ description: "", instructions: "", at: 0, save: 0 }),
  // A save replaces the whole text, so each one is stored whole.
  checkpointWhen: () => true,
});

/** The save a call committed: a rerun after an eviction finds it and saves nothing again. Ends with the call. */
const SaveReceipt = defineDoc<{ save: number }>({
  kind: "app.skill-save",
  version: 1,
  scope: "task",
  initial: () => ({ save: 0 }),
  checkpointWhen: () => false,
});

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/u;

/** A skill name is a path segment and a word a person says: lowercase letters, digits and hyphens. */
export const isSkillName = (name: string): boolean => SKILL_NAME.test(name);

export const MAX_SKILLS = 100;
export const MAX_SKILL_CHARACTERS = 20_000;

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
/** A call that changed nothing: the model reads why, and a program reads `isError`. */
const refused = (value: string) => ({ ...text(value), isError: true });

/** The file a skill is, with the description first, as the agent skills standard writes it. */
export const skillFile = (name: string, description: string, instructions: string): string =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions.trim()}\n`;

/**
 * Writes the skill's file from its newest save, until no newer save landed during the write. Whichever call writes
 * last has read the newest save after the save before it committed, so the file ends as the newest save, also when a
 * slower call's write lands after a newer one. Answers the last save it wrote, which a failed write after it leaves on
 * the computer, or undefined when it wrote none.
 */
async function writeNewest(
  env: ExecutionEnv,
  read: DocumentReader,
  name: string,
  context: Context,
): Promise<Readonly<SkillText> | undefined> {
  const newestSave = async () => {
    const newest = await read.snapshot(SkillText, name, context);
    if (newest === undefined) throw new Error(`The skill ${name} has no saved text.`);
    return newest;
  };
  let written: Readonly<SkillText> | undefined;
  for (;;) {
    const newest = await newestSave();
    const result = await env.writeFile(
      skillPath(name),
      skillFile(name, newest.description, newest.instructions),
      context,
    );
    if (!result.ok) return written;
    written = newest;
    if ((await newestSave()).save === newest.save) return written;
  }
}

/** A commit in the session, as a tool's api and the Harness both make one. */
type SkillCommit = (work: (tx: Tx) => Promise<void>) => Promise<unknown>;

/**
 * Writes a skill's file from its newest save, then lists the save it wrote: the entry describes what the file now
 * holds, unless a later write moved it further or the skill was removed. A save and a reset both write through here,
 * so whichever writes last ends the file, and the entry, on the newest save.
 */
async function writeSkillFile(
  env: ExecutionEnv,
  read: DocumentReader,
  commit: SkillCommit,
  name: string,
  context: Context,
): Promise<Readonly<SkillText> | undefined> {
  const written = await writeNewest(env, read, name, context);
  if (written === undefined) return undefined;
  await commit(async (tx) => {
    const library = await tx.doc(SkillLibrary);
    const index = library.skills.findIndex((entry) => entry.name === name);
    if (index === -1 || (library.skills[index]!.save ?? 0) >= written.save) return;
    library.skills[index] = {
      name,
      description: written.description,
      at: written.at,
      save: written.save,
    };
  });
  return written;
}

/** What a save did: whether this save (or a newer one over it) is on the computer, and what a person reads. */
export type SkillSaveOutcome = { readonly saved: boolean; readonly message: string };

/**
 * Saves one skill: its text in the session, then its file on the computer from the newest save. What the tool does,
 * and what an imported template does for each skill it brings (src/templates.ts). With `once` (the tool's), a rerun
 * of the same call saves nothing again; an import keeps its own record of what it made, and saves the same text twice
 * at most.
 */
export async function saveSkill(
  api: ToolExecutionApi,
  args: { readonly name: string; readonly description: string; readonly instructions: string },
  context: Context,
  once = true,
): Promise<SkillSaveOutcome> {
  const refuse = (message: string): SkillSaveOutcome => ({ saved: false, message });
  if (!isSkillName(args.name)) {
    return refuse(
      "Not saved: a skill's name is lowercase letters, digits and hyphens, such as weekly-summary.",
    );
  }
  if (api.env === undefined)
    return refuse("Not saved: this conversation has no computer to keep the skill on.");
  const description = args.description.replace(/\s+/gu, " ").trim();
  const own = await api.commit(async (tx) => {
    const receipt = once ? await tx.doc(SaveReceipt, api.taskId) : undefined;
    if (receipt !== undefined && receipt.save > 0) return receipt.save;
    const library = await tx.doc(SkillLibrary);
    if (!library.skills.some(({ name }) => name === args.name)) {
      if (library.skills.length >= MAX_SKILLS) return undefined;
      // A new skill takes its place, and is listed, in this commit: its first write moves nothing forward.
      library.skills.push({ name: args.name, description, at: api.now(), save: 0 });
    }
    library.saves = (library.saves ?? 0) + 1;
    const skill = await tx.doc(SkillText, args.name, null);
    skill.description = description;
    skill.instructions = args.instructions;
    skill.at = api.now();
    skill.save = library.saves;
    if (receipt !== undefined) receipt.save = library.saves;
    return library.saves;
  }, context);
  if (own === undefined)
    return refuse(`Not saved: the library holds ${MAX_SKILLS} skills. Remove one first.`);
  const written = await writeSkillFile(
    api.env,
    api,
    (work) => api.commit(work, context),
    args.name,
    context,
  );
  // This save is on the computer, or a newer save over it, only when a write of one of them succeeded.
  if (written === undefined || written.save < own) {
    return refuse(
      `Not saved: the computer could not write ${skillPath(args.name)}. Save it again once the computer answers.`,
    );
  }
  return { saved: true, message: `Saved the skill ${args.name} at ${skillPath(args.name)}.` };
}

/**
 * Writes every listed skill's file again from its newest save in the session, onto a computer a person reset
 * (src/computer.ts): the reset erased the files, and the session still holds what was saved, as Grok Bot's Reset
 * rebuilds from the last saved data. It writes through the path a save does, so a bot's save meanwhile still ends the
 * file on the newest save, and a save whose write failed before the reset is listed once its file is written. An edit
 * made to a file on the computer and never saved goes with the reset. Answers the skills it wrote, and those it could
 * not.
 */
export async function restoreSkillFiles(
  harness: DocumentReader & Pick<Harness, "commit">,
  env: ExecutionEnv,
  context: Context,
): Promise<{ readonly written: readonly string[]; readonly failed: readonly string[] }> {
  const library = await harness.snapshot(SkillLibrary, context);
  const written: string[] = [];
  const failed: string[] = [];
  const commit: SkillCommit = (work) => harness.commit(work, context);
  for (const { name } of library?.skills ?? []) {
    // One that cannot be written is named, and the rest are still written.
    const wrote = await writeSkillFile(env, harness, commit, name, context).catch(() => undefined);
    (wrote === undefined ? failed : written).push(name);
  }
  return { written, failed };
}

/** A skill's newest saved text, from the session: what a template carries of it. */
export async function readSkill(
  read: DocumentReader,
  name: string,
  context: Context,
): Promise<{ readonly description: string; readonly instructions: string } | undefined> {
  const saved = await read.snapshot(SkillText, name, context);
  return saved === undefined || saved.save === 0
    ? undefined
    : { description: saved.description, instructions: saved.instructions };
}

export const saveSkillTool: ToolRegistration = {
  name: SAVE_SKILL_TOOL_NAME,
  description:
    "Save a skill: the steps, decision rules, output and safety boundaries of a task, so you or another bot of this " +
    "workspace can do it again by name. Save one when a person asks you to, from the work you just did. Saving under " +
    "a name that exists replaces that skill. A skill is the workspace's, and every bot follows it: write only the " +
    "task's own steps, never your own rules, preferences or memory, which belong to you and not to the task.",
  parameters: obj({
    name: str({ description: "Lowercase words joined by hyphens, such as weekly-support-summary" }),
    description: str({ minLength: 1, maxLength: 200, description: "One line: when to use it" }),
    instructions: str({
      minLength: 1,
      maxLength: MAX_SKILL_CHARACTERS,
      description:
        "The skill itself, in Markdown: what to do, in order, and what to deliver. No rule of your own memory: " +
        "another bot that follows it keeps its own",
    }),
  }),
  // A rerun finds its receipt and saves nothing again, and writes the file only from the newest save.
  replay: "safe",
  execute: async (
    args: { readonly name: string; readonly description: string; readonly instructions: string },
    api,
    context,
  ) => {
    const outcome = await saveSkill(api, args, context);
    return outcome.saved ? text(outcome.message) : refused(outcome.message);
  },
};

export const removeSkillTool: ToolRegistration = {
  name: REMOVE_SKILL_TOOL_NAME,
  description:
    "Remove a skill from the workspace's library by name, when a person asks or it no longer holds.",
  parameters: obj({ name: str({ description: "The skill's name" }) }),
  replay: "safe",
  execute: async ({ name }: { readonly name: string }, api, context) => {
    const removed = await api.commit(async (tx) => {
      const library = await tx.doc(SkillLibrary);
      const index = library.skills.findIndex((skill) => skill.name === name);
      if (index === -1) return false;
      library.skills.splice(index, 1);
      return true;
    }, context);
    if (!removed) return text(`No skill is named ${name}.`);
    // The file stays on the computer, as a person's own file would; the library no longer lists it.
    return text(`Removed ${name} from the library. Its file stays at ${skillPath(name)}.`);
  },
};

export function renderSkills(skills: readonly SkillEntry[]): string {
  const intro =
    `Skills are this workspace's saved ways of doing a task, files on your computer under ${SKILLS_DIRECTORY}/. ` +
    `When a request matches one, read its file with the read tool and follow it. ${SAVE_SKILL_TOOL_NAME} saves a new ` +
    "one when a person asks you to keep how you did something.";
  if (skills.length === 0) return `${intro}\n\nThe library is empty.`;
  const lines = skills
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map((skill) => `- ${skill.name} (${skillPath(skill.name)}): ${skill.description}`);
  return `${intro}\n\n${lines.join("\n")}`;
}

export const skillTools = [saveSkillTool, removeSkillTool];

/** Selected only where a conversation runs on the workspace's computer, which holds the files. */
export const skillsExtension = defineExtension({
  name: "skills",
  tools: skillTools,
  sections: [
    section("skills", async ({ read }, context) =>
      renderSkills((await read.snapshot(SkillLibrary, context))?.skills ?? []),
    ),
  ],
});
