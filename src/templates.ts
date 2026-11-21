import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import {
  defineDoc,
  defineExtension,
  type Harness,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { addNote, BotMemory, MAX_BOT_NOTES } from "./memory.ts";
import { chatName, createChat, PersonChat, pictureOf } from "./person-chat.ts";
import {
  type BotPicture,
  isBotPicture,
  MAIN_BOT_NAME,
  MAIN_BOT_PICTURE,
  MAX_BOT_NAME_CHARACTERS,
} from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import {
  anchorRecurrence,
  cadenceWords,
  copyRecurrence,
  daysProblem,
  DeliverScheduledInstruction,
  firstRunAt,
  type LiveDelivery,
  liveDeliveries,
  nextRecurrenceRunAt,
  routineOf,
  type ScheduledInstruction,
  type ScheduleRecurrence,
} from "./schedule.ts";
import { MAX_SKILL_CHARACTERS, readSkill, saveSkill, SkillLibrary } from "./skills.ts";
import { MIN_RECURRENCE_MINUTES } from "./tools.ts";

/**
 * A bot shared as a template (ADR 0001: "A template is how a bot starts"), as Grok Bot shares one
 * (https://docs.x.ai/grok-bot/bots#share-a-bot): the bot's identity, the rules it was given that are marked
 * shareable, the skills it names, and its routines' definitions. Never the computer's other files, never a login, never
 * its history or what it learned about the person: "They never get your computer, logins, or conversation history."
 * The general bot, which starts with nothing, is the default template; a bot made from a template keeps its code.
 *
 * A template is stored once for the whole deployment under a short code, so another workspace imports it by that code
 * or by the link that carries it. Sharing a bot again updates the same code; deleting the bot deletes its template.
 */
export type BotTemplate = {
  readonly version: 1;
  readonly name: string;
  readonly picture: BotPicture;
  /** The rules the bot was given and marked shareable: what a copy of it starts its memory with. */
  readonly instructions: readonly string[];
  readonly skills: readonly {
    readonly name: string;
    readonly description: string;
    /** The skill's steps, as its file holds them under its front matter. */
    readonly instructions: string;
  }[];
  /** Each recurring routine's instruction and cadence; its next run is computed where it is imported. */
  readonly routines: readonly {
    readonly instruction: string;
    readonly recurrence: ScheduleRecurrence;
    /** One past deadline of the routine, which sets its time of day where it is imported. */
    readonly anchor: number;
  }[];
};

/** Where templates live: one store for the deployment, so a template outlives the workspace that shared it. */
export type TemplateStore = {
  /** Stores a template under `code`, or under a new code when none is given; answers the code. */
  put(template: BotTemplate, code?: string): Promise<string>;
  get(code: string): Promise<BotTemplate | undefined>;
  delete(code: string): Promise<void>;
};

export const SHARE_BOT_TOOL_NAME = "share_bot";
export const IMPORT_BOT_TOOL_NAME = "import_bot";
/** What a template may carry: a few skills and routines, each bounded where it is defined. */
export const MAX_TEMPLATE_SKILLS = 10;
export const MAX_TEMPLATE_ROUTINES = 20;
export const MAX_TEMPLATE_INSTRUCTIONS = 50;

/** `t_` and ten letters and digits: short enough to say, long enough not to guess. */
export const TEMPLATE_CODE = /^t_[a-z0-9]{10}$/u;
export const newTemplateCode = (): string => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `t_${[...bytes].map((byte) => alphabet[byte % alphabet.length]).join("")}`;
};

/** A code, from the code itself or from a link that carries it. */
export const templateCodeOf = (words: string): string | undefined =>
  /t_[a-z0-9]{10}/u.exec(words.trim())?.[0];

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/u;

/** A stored template, read back: anything that does not hold together is no template. */
export function parseTemplate(value: unknown): BotTemplate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.name !== "string" || !isBotPicture(v.picture)) return undefined;
  if (!Array.isArray(v.instructions) || !Array.isArray(v.skills) || !Array.isArray(v.routines))
    return undefined;
  const instructions = v.instructions.filter((each): each is string => typeof each === "string");
  const skills = v.skills.flatMap((each) => {
    const s = each as Record<string, unknown>;
    return typeof s?.name === "string" &&
      SKILL_NAME.test(s.name) &&
      typeof s.description === "string" &&
      typeof s.instructions === "string" &&
      s.instructions.length <= MAX_SKILL_CHARACTERS
      ? [{ name: s.name, description: s.description, instructions: s.instructions }]
      : [];
  });
  const routines = v.routines.flatMap((each) => {
    const r = each as Record<string, unknown>;
    const recurrence = r?.recurrence as ScheduleRecurrence | undefined;
    return typeof r?.instruction === "string" &&
      typeof r.anchor === "number" &&
      typeof recurrence?.timezone === "string" &&
      typeof recurrence.cadence?.interval === "number" &&
      typeof recurrence.cadence.unit === "string" &&
      // A routine repeats at most every five minutes, as one a bot schedules does, wherever the template was made.
      !(
        recurrence.cadence.unit === "minute" && recurrence.cadence.interval < MIN_RECURRENCE_MINUTES
      ) &&
      daysProblem(recurrence) === undefined
      ? [{ instruction: r.instruction, recurrence: copyRecurrence(recurrence), anchor: r.anchor }]
      : [];
  });
  return {
    version: 1,
    name: v.name.slice(0, MAX_BOT_NAME_CHARACTERS),
    picture: v.picture,
    instructions: instructions.slice(0, MAX_TEMPLATE_INSTRUCTIONS),
    skills: skills.slice(0, MAX_TEMPLATE_SKILLS),
    routines: routines.slice(0, MAX_TEMPLATE_ROUTINES),
  };
}

/** What a template holds, as a person reads it before importing it: nothing in it is hidden. */
export function describeTemplate(template: BotTemplate): string {
  const lines = [`${template.picture} ${template.name}`];
  if (template.instructions.length > 0)
    lines.push("Rules:", ...template.instructions.map((rule) => `- ${rule}`));
  if (template.skills.length > 0)
    lines.push(
      "Skills:",
      ...template.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    );
  if (template.routines.length > 0)
    lines.push(
      "Routines:",
      ...template.routines.map(
        ({ instruction, recurrence }) =>
          `- ${cadenceWords(recurrence)}, ${recurrence.timezone}: ${instruction}`,
      ),
    );
  return lines.join("\n");
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/**
 * The routines a bot's live deliveries carry, one per routine: while an occurrence runs, the next one it armed is live
 * too, under the same routine, and the one armed is the routine's.
 */
function routinesOf(live: readonly LiveDelivery[]): Map<string, BotTemplate["routines"][number]> {
  const routines = new Map<string, BotTemplate["routines"][number]>();
  for (const { instruction, cancelled, delivering } of live) {
    if (cancelled || instruction.recurrence === undefined) continue;
    const routine = routineOf(instruction);
    // The occurrence running now gives way to the one it armed.
    if (delivering && routines.has(routine)) continue;
    routines.set(routine, {
      instruction: instruction.instruction,
      recurrence: instruction.recurrence,
      anchor: instruction.runAt,
    });
  }
  return routines;
}

export type TemplateAccess = {
  readonly harness: () => Harness | undefined;
  readonly store: () => TemplateStore | undefined;
};

/** The bot each `import_bot` call made, by the call's task id, and the skills the workspace already had. */
const TemplateImports = defineDoc<{
  made: Record<string, { id: number; existing: string[] }>;
}>({
  kind: "app.template-imports",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ made: {} }),
  checkpointWhen: () => false,
});

export function createTemplateTools(access: TemplateAccess): ToolRegistration[] {
  const shareTool: ToolRegistration = {
    name: SHARE_BOT_TOOL_NAME,
    description:
      "Share yourself as a template another workspace can import: your name and picture, the rules in your memory " +
      "marked shareable, the skills you name, and your recurring routines. Never your conversation, your other " +
      "memory, the computer's other files or any login. Use it when a person asks to share you or make a copy of you; " +
      "sharing again updates the same template. Tell them the code it answers and what the template holds.",
    parameters: obj({
      skills: opt(
        arr(str({ description: "A skill's name from the library" }), {
          maxItems: MAX_TEMPLATE_SKILLS,
          description: "The skills of the library this bot's job uses",
        }),
      ),
    }),
    replay: "safe",
    execute: async (args: { readonly skills?: readonly string[] }, api, context) => {
      const session = access.harness();
      const store = access.store();
      if (session === undefined || store === undefined)
        return text("Not shared: this deployment keeps no templates.");
      const self = api.conversationId;
      const chat = await session.snapshot(PersonChat, self, context);
      const identity =
        self === ROOT_CONVERSATION_ID
          ? { name: MAIN_BOT_NAME, picture: MAIN_BOT_PICTURE }
          : {
              name: (chat === undefined ? "" : chatName(chat)) || "Bot",
              picture: chat === undefined ? MAIN_BOT_PICTURE : pictureOf(chat, self),
            };
      const { instructions, routines, library } = await api.commit(async (tx) => {
        const memory = await tx.doc(BotMemory, self);
        const live = await liveDeliveries(tx, self);
        return {
          instructions: memory.notes
            .filter((note) => note.kind === "rule" && note.shareable === true)
            .map((note) => note.text),
          routines: [...routinesOf(live).values()],
          library: (await tx.doc(SkillLibrary)).skills.map(({ name }) => name),
        };
      }, context);
      const skills: BotTemplate["skills"][number][] = [];
      for (const name of new Set(args.skills ?? [])) {
        const saved = library.includes(name) ? await readSkill(session, name, context) : undefined;
        if (saved === undefined)
          return text(`Not shared: no skill of the library is named ${name}.`);
        skills.push({ name, ...saved });
      }
      const template: BotTemplate = {
        version: 1,
        name: identity.name,
        picture: identity.picture,
        instructions: instructions.slice(0, MAX_TEMPLATE_INSTRUCTIONS),
        skills,
        routines: routines.slice(0, MAX_TEMPLATE_ROUTINES),
      };
      // A bot shared before keeps its code: the template is updated where its link already points.
      const code = await store.put(template, chat?.shared);
      if (self !== ROOT_CONVERSATION_ID && chat?.chat === true && chat.shared !== code) {
        await api.commit(async (tx) => {
          (await tx.doc(PersonChat, self)).shared = code;
        }, context);
      }
      return {
        ...text(`Shared as template ${code}. It holds:\n${describeTemplate(template)}`),
        details: { code },
      };
    },
  };

  const importTool: ToolRegistration = {
    name: IMPORT_BOT_TOOL_NAME,
    description:
      "Add a bot to this workspace from a template another workspace shared, by its code (t_ and ten letters and " +
      "digits) or a link that carries it. The new bot starts with the template's name, picture, rules, skills and " +
      "routines, and nothing of anyone's history. Use it when a person gives you a template's code or link.",
    parameters: obj({
      code: str({ minLength: 1, maxLength: 2_000, description: "The code or link" }),
    }),
    replay: "safe",
    execute: async ({ code: given }: { readonly code: string }, api, context) => {
      const store = access.store();
      if (store === undefined) return text("Not imported: this deployment keeps no templates.");
      const code = templateCodeOf(given);
      if (code === undefined) return text("Not imported: that is not a template's code or link.");
      const template = await store.get(code);
      if (template === undefined) return text(`Not imported: no template has code ${code}.`);
      const now = api.now();
      // One bot per call: a replayed call finds the bot it made, and the routines, rules and skills it gave it.
      const made = await api.commit(async (tx) => {
        const imports = await tx.doc(TemplateImports, api.conversationId);
        const done = imports.made[String(api.taskId)];
        if (done !== undefined) return done;
        const record = await createChat(tx, {
          name: template.name,
          picture: template.picture,
          template: code,
        });
        const memory = await tx.doc(BotMemory, record.id);
        template.instructions.forEach((rule, index) => {
          addNote(
            memory,
            { id: `t${index + 1}`, kind: "rule", text: rule, at: now, shareable: true },
            MAX_BOT_NOTES,
          );
        });
        for (const [index, shared] of template.routines.entries()) {
          // A routine on chosen days keeps its time; one shared without it takes its anchor's.
          const routine = {
            ...shared,
            recurrence: anchorRecurrence(shared.recurrence, shared.anchor),
          };
          const instruction: ScheduledInstruction = {
            id: `${HOST_REQUEST_PREFIX.schedule}template-${record.id}-${index}`,
            conversationId: record.id,
            instruction: routine.instruction,
            // The routine's next deadline where it is imported: the one it had, or the first after now.
            runAt: firstRunAt(
              routine.anchor > now
                ? routine.anchor
                : nextRecurrenceRunAt(routine.anchor, routine.recurrence, now),
              routine.recurrence,
            ),
            recurrence: routine.recurrence,
          };
          await tx.createTask(DeliverScheduledInstruction, instruction, {
            ownership: { kind: "conversation" },
            conversationId: record.id,
            background: true,
          });
        }
        // The skills the workspace had before: a template's skill never replaces one of the same name.
        const existing = (await tx.doc(SkillLibrary)).skills
          .map(({ name }) => name)
          .filter((name) => template.skills.some((skill) => skill.name === name));
        const entry = { id: record.id, existing };
        imports.made = { ...imports.made, [String(api.taskId)]: entry };
        return entry;
      }, context);
      const skipped: string[] = [...made.existing];
      for (const skill of template.skills) {
        if (made.existing.includes(skill.name)) continue;
        // The import keeps its own record of what it made: a rerun saves the same text again, never a second bot.
        const outcome = await saveSkill(api, skill, context, false);
        if (!outcome.saved) skipped.push(skill.name);
      }
      return {
        ...text(
          `Imported ${template.name} (id ${made.id}).` +
            (skipped.length === 0 ? "" : ` Skills not added: ${skipped.join(", ")}.`),
        ),
        details: { id: made.id, code },
      };
    },
  };
  return [shareTool, importTool];
}

export function createTemplateExtension(access: TemplateAccess) {
  const tools = createTemplateTools(access);
  return { tools, extension: defineExtension({ name: "templates", tools }) };
}

/** Reads a template for its preview link, with nothing a person could not read in the bot's own chat. */
export async function templatePreview(
  store: TemplateStore,
  code: string,
): Promise<BotTemplate | undefined> {
  return TEMPLATE_CODE.test(code) ? store.get(code) : undefined;
}
