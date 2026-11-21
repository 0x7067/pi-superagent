import { obj, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  defineExtension,
  type DocumentReader,
  section,
  type ToolRegistration,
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
 * Bots save concurrently, and a save can rerun after an eviction, so a save is one commit: the index entry and the
 * text together, in the session. The file is written from the session's newest save afterwards, never from the
 * call's own arguments, so a slow or rerun call cannot put an older save over a newer one.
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
};

export const SkillLibrary = defineDoc<{
  skills: SkillEntry[];
  /** How many saves the library has taken: each save's number, which orders saves of one name. */
  saves: number;
}>({
  kind: "app.skills",
  version: 1,
  scope: "session",
  initial: () => ({ skills: [], saves: 0 }),
  checkpointWhen: () => false,
});

/** A skill's newest save, which its file is written from; `save` is its number in the library. */
const SkillText = defineDocFamily<
  { description: string; instructions: string; save: number },
  null
>({
  kind: "app.skill",
  family: true,
  version: 1,
  scope: "session",
  initial: () => ({ description: "", instructions: "", save: 0 }),
  // A save replaces the whole text, so each one is stored whole.
  checkpointWhen: () => true,
});

/** That a call committed its save: a rerun after an eviction finds it and saves nothing again. Ends with the call. */
const SaveReceipt = defineDoc<{ saved: boolean }>({
  kind: "app.skill-save",
  version: 1,
  scope: "task",
  initial: () => ({ saved: false }),
  checkpointWhen: () => false,
});

/** A name is a path segment and a word a person says: lowercase letters, digits and hyphens. */
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/u;
export const MAX_SKILLS = 100;
export const MAX_SKILL_CHARACTERS = 20_000;

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** The file a skill is, with the description first, as the agent skills standard writes it. */
export const skillFile = (name: string, description: string, instructions: string): string =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions.trim()}\n`;

/**
 * Writes the skill's file from its newest save, until no newer save landed during the write. Whichever call writes
 * last has read the newest save after the save before it committed, so the file ends as the newest save, also when a
 * slower call's write lands after a newer one. A skill removed meanwhile keeps its file, as a removal does.
 */
async function writeNewest(
  env: ExecutionEnv,
  read: DocumentReader,
  name: string,
  context: Context,
): Promise<boolean> {
  for (;;) {
    const newest = await read.snapshot(SkillText, name, context);
    if (newest === undefined) return true;
    const written = await env.writeFile(
      skillPath(name),
      skillFile(name, newest.description, newest.instructions),
      context,
    );
    if (!written.ok) return false;
    if ((await read.snapshot(SkillText, name, context))?.save === newest.save) return true;
  }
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
    if (!NAME.test(args.name)) {
      return text(
        "Not saved: a skill's name is lowercase letters, digits and hyphens, such as weekly-summary.",
      );
    }
    if (api.env === undefined)
      return text("Not saved: this conversation has no computer to keep the skill on.");
    const description = args.description.replace(/\s+/gu, " ").trim();
    const saved = await api.commit(async (tx) => {
      const receipt = await tx.doc(SaveReceipt, api.taskId);
      if (receipt.saved) return true;
      const library = await tx.doc(SkillLibrary);
      const index = library.skills.findIndex(({ name }) => name === args.name);
      if (index === -1 && library.skills.length >= MAX_SKILLS) return false;
      const entry = { name: args.name, description, at: api.now() };
      if (index === -1) library.skills.push(entry);
      else library.skills[index] = entry;
      library.saves += 1;
      const skill = await tx.doc(SkillText, args.name, null);
      skill.description = description;
      skill.instructions = args.instructions;
      skill.save = library.saves;
      receipt.saved = true;
      return true;
    }, context);
    if (!saved) return text(`Not saved: the library holds ${MAX_SKILLS} skills. Remove one first.`);
    if (!(await writeNewest(api.env, api, args.name, context))) {
      return text(
        `Saved ${args.name} in the library, but the computer could not write ${skillPath(args.name)}. ` +
          "Save it again once the computer answers.",
      );
    }
    return text(`Saved the skill ${args.name} at ${skillPath(args.name)}.`);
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
      await tx.retireDoc(SkillText, name);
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
