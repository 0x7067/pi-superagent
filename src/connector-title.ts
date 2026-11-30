/** The title of a custom connector, as Connect apps shows it. */
export const MAX_CONNECTOR_TITLE_CHARACTERS = 60;

export function connectorTitle(value: string): string | undefined {
  const title = value.trim();
  return title !== "" && title.length <= MAX_CONNECTOR_TITLE_CHARACTERS ? title : undefined;
}
