/**
 * A bot's picture (ADR 0001, "A bot is a chat a person keeps"): one of these characters, which every platform draws
 * without an image to load. Grok Bot lets a person pick a shape and colour for a new Bot's picture
 * (https://docs.x.ai/grok-bot/bots#create-a-bot); a fixed set of emoji is the same choice with nothing to store or
 * generate.
 */
export const BOT_PICTURE_CHOICES = [
  { picture: "🤖", label: "Robot" },
  { picture: "🦊", label: "Fox" },
  { picture: "🦉", label: "Owl" },
  { picture: "🐙", label: "Octopus" },
  { picture: "🐝", label: "Bee" },
  { picture: "🌱", label: "Sprout" },
  { picture: "🔭", label: "Telescope" },
  { picture: "📚", label: "Books" },
  { picture: "🧭", label: "Compass" },
  { picture: "🛠️", label: "Tools" },
  { picture: "🎨", label: "Palette" },
  { picture: "📈", label: "Chart" },
] as const;
export type BotPicture = (typeof BOT_PICTURE_CHOICES)[number]["picture"];

export const BOT_PICTURES: readonly BotPicture[] = BOT_PICTURE_CHOICES.map(
  (choice) => choice.picture,
);

/** The main conversation is the workspace's primary bot, and these are its name and picture. */
export const MAIN_BOT_NAME = "Main";
export const MAIN_BOT_PICTURE: BotPicture = BOT_PICTURE_CHOICES[0].picture;

export const isBotPicture = (value: unknown): value is BotPicture =>
  typeof value === "string" && (BOT_PICTURES as readonly string[]).includes(value);

/** The picture a bot shows until a person picks one: the same for one conversation everywhere, and Main's never. */
export const defaultBotPicture = (conversationId: number): BotPicture =>
  BOT_PICTURES[1 + (conversationId % (BOT_PICTURES.length - 1))]!;

/** How long a bot's name may be: a name, not a paragraph. The list draws one line of it. */
export const MAX_BOT_NAME_CHARACTERS = 80;

/** How long a bot's label may be: a role in a few words, such as `Bookkeeper`, drawn on one line under its name. */
export const MAX_BOT_LABEL_CHARACTERS = 40;

/** Normalize a name a person gives a bot or chat. An empty name leaves it to the agent. */
export const normalizeBotName = (name: string): string =>
  name.trim().slice(0, MAX_BOT_NAME_CHARACTERS);
