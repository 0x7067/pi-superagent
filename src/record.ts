/** Narrow an object before reading fields. Arrays are checked separately at the input boundary. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one field of an object, including an array, while leaving its value unvalidated. */
export function objectField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Read a string value, with empty text for other input. */
export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
