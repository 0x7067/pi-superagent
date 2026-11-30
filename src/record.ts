/** Narrow an object before reading fields. Arrays are checked separately at the input boundary. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
