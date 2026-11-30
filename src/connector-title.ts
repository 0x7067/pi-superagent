/** The title of a custom connector, as Connect apps shows it. */
export const MAX_CONNECTOR_TITLE_CHARACTERS = 60;

export function connectorTitle(value: string): string | undefined {
  const title = value.trim();
  return title !== "" && title.length <= MAX_CONNECTOR_TITLE_CHARACTERS ? title : undefined;
}

/** The short name of a custom connector made from a connector's label: "Linear API" → `linear-api`. */
export function connectorName(title: string, taken: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .replace(/^[^a-z]+/u, "")
      .slice(0, 16)
      .replace(/-+$/u, "") || "app";
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

/** Names that already identify an installed app or a catalog entry. */
export function takenConnectorNames(
  installed: readonly { readonly name: string }[],
  catalog: readonly { readonly id: string }[],
): ReadonlySet<string> {
  return new Set([...installed.map((app) => app.name), ...catalog.map((entry) => entry.id)]);
}
